/**
 * Generation job queue (PostgreSQL-backed).
 *
 * Statuses: QUEUED → PROCESSING → COMPLETED | FAILED | CANCELLED.
 *
 * Guarantees:
 *   - idempotency: the same idempotencyKey never creates a second job;
 *   - de-duplication: a job with the same dedupeKey that is still QUEUED is returned
 *     instead of stacking duplicates (an accidental double click or retry cannot start
 *     the same generation twice);
 *   - atomic claiming: only one worker can claim a job;
 *   - precise failures: every failure stores a client-safe message, the error code and
 *     the reference ID; raw exception text never reaches the client;
 *   - stale recovery: a PROCESSING job is only re-queued when it has produced no event
 *     for the whole lease window, and retry exhaustion marks the job FAILED instead of
 *     looping forever.
 */
import { getDb } from "@/lib/db";
import { generationJobs, generationJobEvents, type GenerationJob } from "@/lib/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { GenerationJobType } from "@/shared/types";
import { getConfigVersion } from "@/lib/ai/router";
import { log } from "@/lib/logging";
import { AppError, appError, isAppError, sqlStateOf, toAppError } from "@/lib/errors";

/** @deprecated Use AppError with a JOB_* code. Kept for existing imports. */
export class JobConflict extends AppError {
  readonly job: GenerationJob;
  constructor(job: GenerationJob) {
    super({ code: "JOB_DUPLICATE", details: { jobId: job.id, status: job.status } });
    this.name = "JobConflict";
    this.job = job;
  }
}

export interface EnqueueInput {
  userId: string;
  jobType: GenerationJobType;
  projectId?: string | null;
  storyId?: string | null;
  chapterId?: string | null;
  payload?: Record<string, unknown>;
  dedupeKey?: string;
  idempotencyKey?: string;
  maxRetries?: number;
  provider?: string | null;
  model?: string | null;
  configVersion?: number;
}

export interface EnqueueResult {
  id: string;
  created: boolean;
  job: GenerationJob;
  /** Why an existing job was returned instead of creating a new one. */
  reused?: "idempotency_key" | "dedupe_key";
}

/** Insert a QUEUED job with a snapshot of the AI config version. */
export async function enqueueJob(input: EnqueueInput): Promise<EnqueueResult> {
  const db = await getDb();
  const configVersion = input.configVersion ?? (await getConfigVersion());

  // Idempotency: return the existing job instead of creating a duplicate.
  if (input.idempotencyKey) {
    const existing = await db.select().from(generationJobs).where(eq(generationJobs.idempotencyKey, input.idempotencyKey)).limit(1);
    if (existing[0]) return { id: existing[0].id, created: false, job: existing[0], reused: "idempotency_key" };
  }

  // Dedupe: do not stack duplicates of work that is already waiting or running.
  if (input.dedupeKey) {
    const rows = await db
      .select()
      .from(generationJobs)
      .where(and(eq(generationJobs.dedupeKey, input.dedupeKey), inArray(generationJobs.status, ["QUEUED", "PROCESSING"])))
      .limit(1);
    if (rows[0]) return { id: rows[0].id, created: false, job: rows[0], reused: "dedupe_key" };
  }

  let job: GenerationJob;
  try {
    [job] = await db.insert(generationJobs).values({
      id: crypto.randomUUID(),
      userId: input.userId,
      projectId: input.projectId ?? null,
      storyId: input.storyId ?? null,
      chapterId: input.chapterId ?? null,
      jobType: input.jobType,
      status: "QUEUED",
      provider: input.provider ?? null,
      model: input.model ?? null,
      configVersion,
      payload: input.payload ?? {},
      dedupeKey: input.dedupeKey ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      maxRetries: input.maxRetries ?? 3,
    }).returning();
  } catch (err) {
    // Two requests raced on the same idempotency key: the other one won.
    if (sqlStateOf(err) === "23505" && input.idempotencyKey) {
      const existing = await db.select().from(generationJobs).where(eq(generationJobs.idempotencyKey, input.idempotencyKey)).limit(1);
      if (existing[0]) return { id: existing[0].id, created: false, job: existing[0], reused: "idempotency_key" };
    }
    const dbErr = toAppError(err, { operation: "queueing the generation job", table: "generation_jobs", dbOperation: "generation_jobs.insert" });
    throw appError("JOB_SUBMIT_FAILED", {
      cause: err,
      meta: {
        jobType: input.jobType,
        dbErrorCode: dbErr.code,
        dbErrorMessage: dbErr.message,
        sqlState: dbErr.meta.sqlState ?? null,
      },
    });
  }

  await recordJobEvent(job.id, "enqueued", { jobType: input.jobType, jobId: job.id });
  return { id: job.id, created: true, job };
}

/** Append a monotonically-increasing event for a job. */
export async function recordJobEvent(jobId: string, eventType: string, data: Record<string, unknown> = {}): Promise<number> {
  const db = await getDb();
  const rows = await db.select({ maxSeq: sql<number>`coalesce(max(${generationJobEvents.seq}), 0)` }).from(generationJobEvents).where(eq(generationJobEvents.jobId, jobId));
  const seq = (rows[0]?.maxSeq ?? 0) + 1;
  try {
    await db.insert(generationJobEvents).values({ id: crypto.randomUUID(), jobId, seq, eventType, data });
  } catch (err) {
    // Unique constraint on (jobId, seq): a concurrent writer took this sequence number.
    // The event is not critical, so the collision is ignored; any other failure is real.
    if (sqlStateOf(err) === "23505") return seq;
    throw err;
  }
  return seq;
}

export async function getJob(jobId: string, userId?: string): Promise<GenerationJob | null> {
  const db = await getDb();
  const rows = await db.select().from(generationJobs).where(eq(generationJobs.id, jobId)).limit(1);
  const job = rows[0];
  if (!job) return null;
  if (userId && job.userId !== userId) return null;
  return job;
}

/** Fetch a job the caller must own, or throw the precise reason it is not available. */
export async function requireJob(jobId: string, userId: string): Promise<GenerationJob> {
  const job = await getJob(jobId, userId);
  if (!job) {
    throw appError("JOB_NOT_FOUND", {
      message: "This generation job does not exist, or it belongs to another account.",
      meta: { jobId },
    });
  }
  return job;
}

export async function listJobs(userId: string, limit = 50, offset = 0): Promise<{ jobs: GenerationJob[]; total: number }> {
  const db = await getDb();
  const rows = await db.select().from(generationJobs).where(eq(generationJobs.userId, userId)).orderBy(sql`${generationJobs.createdAt} desc`).limit(limit).offset(offset);
  const countRows = await db.select({ c: sql<number>`count(*)::int` }).from(generationJobs).where(eq(generationJobs.userId, userId));
  return { jobs: rows, total: countRows[0]?.c ?? 0 };
}

const CANCEL_REASONS: Record<string, { code: string; message: string; action: string }> = {
  COMPLETED: { code: "JOB_ALREADY_COMPLETED", message: "This generation has already completed, so it was not cancelled.", action: "Start a new generation if you want different content." },
  FAILED: { code: "JOB_ALREADY_FAILED", message: "This generation has already failed, so it was not cancelled.", action: "Start a new generation to try again." },
  CANCELLED: { code: "JOB_ALREADY_CANCELLED", message: "This generation was already cancelled.", action: "Start a new generation if you still need it." },
};

/**
 * Cancel a job. Throws the exact reason when the job cannot be cancelled (not found,
 * already completed, already failed, already cancelled).
 */
export async function cancelJob(jobId: string, userId: string): Promise<GenerationJob> {
  const db = await getDb();
  const job = await requireJob(jobId, userId);
  const reason = CANCEL_REASONS[job.status];
  if (reason) {
    throw appError(reason.code, { message: reason.message, action: reason.action, details: { jobId, status: job.status } });
  }
  const updated = await db
    .update(generationJobs)
    .set({ status: "CANCELLED", canceledAt: new Date() })
    .where(and(eq(generationJobs.id, jobId), inArray(generationJobs.status, ["QUEUED", "PROCESSING"])))
    .returning();
  if (!updated[0]) {
    // The status changed between the read and the update (e.g. the worker finished it).
    const fresh = await getJob(jobId, userId);
    const freshReason = fresh ? CANCEL_REASONS[fresh.status] : undefined;
    throw appError(freshReason?.code ?? "JOB_ALREADY_COMPLETED", {
      message: freshReason?.message ?? "This generation finished before it could be cancelled.",
      action: freshReason?.action,
      details: { jobId, status: fresh?.status ?? null },
    });
  }
  await recordJobEvent(jobId, "cancelled", { status: "CANCELLED" });
  return updated[0] as GenerationJob;
}

/** Best-effort cancel used by internal callers that do not need the reason. */
export async function tryCancelJob(jobId: string, userId: string): Promise<boolean> {
  try {
    await cancelJob(jobId, userId);
    return true;
  } catch (err) {
    if (isAppError(err) && err.code.startsWith("JOB_")) return false;
    throw err;
  }
}

export async function updateJobProgress(jobId: string, progress: number, stage?: string) {
  const db = await getDb();
  await db.update(generationJobs).set({ progress, currentStage: stage ?? null }).where(eq(generationJobs.id, jobId));
  // The event doubles as a heartbeat: stale-job recovery uses it to tell a live worker
  // from a dead one, so a long generation is never re-queued underneath itself.
  await recordJobEvent(jobId, "progress", { progress, stage });
}

/**
 * Mark a job COMPLETED. Only a job that is still PROCESSING can complete: if the user
 * cancelled it while the processor was running, the cancellation is kept and the
 * function returns false.
 */
export async function completeJob(jobId: string, result?: Record<string, unknown>): Promise<boolean> {
  const db = await getDb();
  const updated = await db
    .update(generationJobs)
    .set({ status: "COMPLETED", completedAt: new Date(), result: result ?? {}, progress: 100, currentStage: "completed" })
    .where(and(eq(generationJobs.id, jobId), eq(generationJobs.status, "PROCESSING")))
    .returning({ id: generationJobs.id });
  if (!updated[0]) {
    await recordJobEvent(jobId, "completion_skipped", { reason: "job is no longer PROCESSING (cancelled or already finished)" });
    return false;
  }
  await recordJobEvent(jobId, "completed", { status: "COMPLETED" });
  return true;
}

/**
 * Mark a job FAILED with a client-safe message, the error code and the reference ID.
 * Raw exception text is never stored here — it goes to the server log only.
 */
export async function failJob(jobId: string, failure: AppError | string, opts: { retryable?: boolean } = {}): Promise<boolean> {
  const db = await getDb();
  const err = typeof failure === "string" ? appError("JOB_PERMANENTLY_FAILED", { message: failure }) : failure;
  const errorMessage = `${err.message} (Reference ID: ${err.referenceId})`.slice(0, 1000);
  // A job that is already CANCELLED / COMPLETED / FAILED keeps its state: a late failure
  // from a processor must never overwrite the user's cancellation.
  const updated = await db.update(generationJobs).set({
    status: "FAILED",
    errorMessage,
    currentStage: "failed",
    completedAt: new Date(),
  }).where(and(eq(generationJobs.id, jobId), inArray(generationJobs.status, ["QUEUED", "PROCESSING"]))).returning({ id: generationJobs.id });
  if (!updated[0]) {
    await recordJobEvent(jobId, "failure_skipped", { code: err.code, reason: "job is no longer QUEUED or PROCESSING" });
    return false;
  }
  await recordJobEvent(jobId, "failed", {
    status: "FAILED",
    code: err.code,
    message: err.message,
    referenceId: err.referenceId,
    retryable: opts.retryable ?? err.retryable,
  });
  return true;
}

/**
 * Record that a job was re-queued and return the new retry count, or null when the job
 * is no longer PROCESSING (cancelled or finished elsewhere) and must be left alone.
 */
export async function incrementRetry(jobId: string): Promise<number | null> {
  const db = await getDb();
  const rows = await db.select().from(generationJobs).where(eq(generationJobs.id, jobId)).limit(1);
  const job = rows[0];
  if (!job) return null;
  const next = job.retryCount + 1;
  const updated = await db
    .update(generationJobs)
    .set({ retryCount: next, status: "QUEUED", currentStage: "retrying" })
    .where(and(eq(generationJobs.id, jobId), eq(generationJobs.status, "PROCESSING")))
    .returning({ id: generationJobs.id });
  if (!updated[0]) return null;
  await recordJobEvent(jobId, "retry", { retryCount: next, status: "QUEUED" });
  return next;
}

export async function getJobEvents(jobId: string, sinceSeq = 0): Promise<Array<{ seq: number; eventType: string; data: Record<string, unknown>; createdAt: Date }>> {
  const db = await getDb();
  const rows = await db.select().from(generationJobEvents).where(and(eq(generationJobEvents.jobId, jobId), sql`${generationJobEvents.seq} > ${sinceSeq}`)).orderBy(generationJobEvents.seq);
  return rows.map((r: any) => ({ seq: r.seq, eventType: r.eventType, data: r.data as Record<string, unknown>, createdAt: r.createdAt }));
}

/** Atomically claim the next queued job (skips cancelled and already-claimed jobs). */
export async function claimNextJob(): Promise<GenerationJob | null> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(generationJobs)
    .where(eq(generationJobs.status, "QUEUED"))
    .orderBy(sql`${generationJobs.createdAt} asc`)
    .limit(1);
  const job = rows[0];
  if (!job) return null;
  const result = await db.update(generationJobs).set({ status: "PROCESSING", startedAt: new Date(), currentStage: "claimed" })
    .where(and(eq(generationJobs.id, job.id), eq(generationJobs.status, "QUEUED")))
    .returning();
  if (!result[0]) return null; // someone else claimed it
  return result[0] as GenerationJob;
}

/**
 * Recover jobs whose worker died mid-processing.
 *
 * A job is only considered stale when it has been PROCESSING for longer than the lease
 * AND has produced no event during that window (a live worker heartbeats through
 * `updateJobProgress`). Jobs that exhausted their retries are failed permanently
 * instead of being re-queued forever.
 */
export async function recoverStaleJobs(leaseMs = 120_000): Promise<{ requeued: number; failed: number }> {
  const db = await getDb();
  const cutoff = new Date(Date.now() - leaseMs);
  const processing = await db.select().from(generationJobs).where(and(eq(generationJobs.status, "PROCESSING"), sql`${generationJobs.startedAt} < ${cutoff}`));
  let requeued = 0;
  let failed = 0;

  for (const job of processing) {
    const recent = await db
      .select({ seq: generationJobEvents.seq })
      .from(generationJobEvents)
      .where(and(eq(generationJobEvents.jobId, job.id), sql`${generationJobEvents.createdAt} >= ${cutoff}`))
      .limit(1);
    if (recent.length > 0) continue; // still alive

    if (job.retryCount >= job.maxRetries) {
      await failJob(job.id, appError("JOB_RETRY_EXHAUSTED", {
        message: `This generation was interrupted ${job.retryCount + 1} time(s) and reached the retry limit (${job.maxRetries}), so it was not retried again.`,
        meta: { jobId: job.id, retryCount: job.retryCount, maxRetries: job.maxRetries },
      }));
      failed++;
      continue;
    }

    const claimed = await db
      .update(generationJobs)
      .set({ status: "QUEUED", currentStage: "recovered", retryCount: job.retryCount + 1 })
      .where(and(eq(generationJobs.id, job.id), eq(generationJobs.status, "PROCESSING")))
      .returning({ id: generationJobs.id });
    if (claimed.length === 0) continue; // another worker got there first
    await recordJobEvent(job.id, "recovered", { status: "QUEUED", retryCount: job.retryCount + 1 });
    requeued++;
  }

  if (requeued > 0 || failed > 0) {
    log.warn("recovered stale generation jobs", { requeued, failed, leaseMs });
  }
  return { requeued, failed };
}
