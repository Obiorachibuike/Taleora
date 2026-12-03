import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { getDb, runMigrations } from "@/lib/db";
import { enqueueJob, claimNextJob, completeJob, cancelJob, getJob, failJob, incrementRetry, recoverStaleJobs, getJobEvents } from "@/lib/jobs/service";
import { users, generationJobs, generationJobEvents } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { appError, isAppError } from "@/lib/errors";

describe("job lifecycle", () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  const otherUserId = "11111111-1111-4111-8111-111111111112";

  beforeAll(async () => {
    await getDb();
    try { await runMigrations(); } catch { /* already applied */ }
    const db = await getDb();
    await db.insert(users).values({ id: userId, email: "job-lifecycle-test@example.com", name: "Job Tester", passwordHash: "test-hash", role: "USER", status: "ACTIVE" }).onConflictDoNothing();
    await db.insert(users).values({ id: otherUserId, email: "job-lifecycle-other@example.com", name: "Other", passwordHash: "test-hash", role: "USER", status: "ACTIVE" }).onConflictDoNothing();
  }, 60000);

  beforeEach(async () => {
    const db = await getDb();
    await db.delete(generationJobs).where(eq(generationJobs.userId, userId));
    await db.delete(generationJobs).where(eq(generationJobs.userId, otherUserId));
  });

  it("enqueues idempotently via idempotency key", async () => {
    const a = await enqueueJob({ userId, jobType: "STORY_GENERATION", payload: { hello: "world" }, idempotencyKey: "test-key-1", dedupeKey: "test-dedupe-1" });
    const b = await enqueueJob({ userId, jobType: "STORY_GENERATION", payload: { hello: "world" }, idempotencyKey: "test-key-1", dedupeKey: "test-dedupe-1" });
    expect(a.id).toBeTruthy();
    expect(a.id).toBe(b.id);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.reused).toBe("idempotency_key");
  });

  it("dedupes while a job with the same dedupe key is queued, and allows a new one afterwards", async () => {
    const first = await enqueueJob({ userId, jobType: "CHAPTER_GENERATION", payload: {}, dedupeKey: "dedupe-a", idempotencyKey: "dedupe-a-1" });
    const second = await enqueueJob({ userId, jobType: "CHAPTER_GENERATION", payload: {}, dedupeKey: "dedupe-a", idempotencyKey: "dedupe-a-2" });
    expect(second.id).toBe(first.id);
    expect(second.created).toBe(false);
    expect(second.reused).toBe("dedupe_key");

    // Finish the first job: the dedupe key is free again.
    const claimed = await claimNextJob();
    expect(claimed?.id).toBe(first.id);
    expect(await completeJob(first.id, { ok: true })).toBe(true);

    const third = await enqueueJob({ userId, jobType: "CHAPTER_GENERATION", payload: {}, dedupeKey: "dedupe-a", idempotencyKey: "dedupe-a-3" });
    expect(third.created).toBe(true);
    expect(third.id).not.toBe(first.id);
  });

  it("claims a QUEUED job, records events, and completes it", async () => {
    const { id } = await enqueueJob({ userId, jobType: "OUTLINE_GENERATION", payload: { projectId: "x" }, idempotencyKey: "claim-key-1" });
    const claimed = await claimNextJob();
    expect(claimed).toBeTruthy();
    expect(claimed!.id).toBe(id);
    expect(claimed!.status).toBe("PROCESSING");

    expect(await completeJob(id, { ok: true })).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    const fresh = await getJob(id, userId);
    expect(fresh?.status).toBe("COMPLETED");
    const events = await getJobEvents(id);
    expect(events.map((e) => e.eventType)).toEqual(["enqueued", "completed"]);
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it("cancels a queued job (user-scoped) and it must not be claimed", async () => {
    const { id } = await enqueueJob({ userId, jobType: "HUMANIZATION", payload: { text: "x" }, idempotencyKey: "cancel-key-1" });
    const cancelled = await cancelJob(id, userId);
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.canceledAt).toBeTruthy();
    const claim = await claimNextJob();
    expect(claim?.id).not.toBe(id);
  });

  it("explains why a job cannot be cancelled", async () => {
    const { id } = await enqueueJob({ userId, jobType: "HUMANIZATION", payload: {}, idempotencyKey: "cancel-key-2" });

    // Another account cannot even see it.
    const notFound = await cancelJob(id, otherUserId).catch((e) => e);
    expect(isAppError(notFound)).toBe(true);
    expect(notFound.code).toBe("JOB_NOT_FOUND");
    expect(notFound.status).toBe(404);

    await cancelJob(id, userId);
    const again = await cancelJob(id, userId).catch((e) => e);
    expect(again.code).toBe("JOB_ALREADY_CANCELLED");
    expect(again.status).toBe(409);

    const completed = await enqueueJob({ userId, jobType: "HUMANIZATION", payload: {}, idempotencyKey: "cancel-key-3" });
    await claimNextJob();
    await completeJob(completed.id);
    const late = await cancelJob(completed.id, userId).catch((e) => e);
    expect(late.code).toBe("JOB_ALREADY_COMPLETED");
  });

  it("never overwrites a cancellation when the processor finishes late", async () => {
    const { id } = await enqueueJob({ userId, jobType: "CHAPTER_GENERATION", payload: {}, idempotencyKey: "late-finish-1" });
    await claimNextJob();
    await cancelJob(id, userId);

    expect(await completeJob(id, { ok: true })).toBe(false);
    expect(await failJob(id, appError("AI_PROVIDER_ERROR"))).toBe(false);
    expect(await incrementRetry(id)).toBeNull();

    const fresh = await getJob(id, userId);
    expect(fresh?.status).toBe("CANCELLED");
    expect(fresh?.errorMessage).toBeNull();
  });

  it("stores a client-safe failure with its code and reference ID", async () => {
    const { id } = await enqueueJob({ userId, jobType: "CHAPTER_GENERATION", payload: {}, idempotencyKey: "fail-key-1" });
    await claimNextJob();
    const err = appError("AI_KEY_MISSING", { meta: { secret: "sk-should-not-leak" } });
    expect(await failJob(id, err)).toBe(true);

    const fresh = await getJob(id, userId);
    expect(fresh?.status).toBe("FAILED");
    expect(fresh?.errorMessage).toContain(err.message);
    expect(fresh?.errorMessage).toContain(`Reference ID: ${err.referenceId}`);
    expect(fresh?.errorMessage).not.toContain("sk-should-not-leak");

    const events = await getJobEvents(id);
    const failed = events.find((e) => e.eventType === "failed");
    expect(failed?.data.code).toBe("AI_KEY_MISSING");
    expect(failed?.data.referenceId).toBe(err.referenceId);
    expect(JSON.stringify(failed?.data)).not.toContain("sk-should-not-leak");
  });

  it("re-queues only stale jobs that produced no heartbeat", async () => {
    const db = await getDb();
    const stale = await enqueueJob({ userId, jobType: "CHAPTER_GENERATION", payload: {}, idempotencyKey: "stale-1" });
    const alive = await enqueueJob({ userId, jobType: "CHAPTER_GENERATION", payload: {}, idempotencyKey: "stale-2" });
    await claimNextJob();
    await claimNextJob();
    const old = new Date(Date.now() - 60_000);
    await db.update(generationJobs).set({ startedAt: old }).where(eq(generationJobs.id, stale.id));
    await db.update(generationJobs).set({ startedAt: old }).where(eq(generationJobs.id, alive.id));
    // The stale job has been silent for the whole lease window; the alive job heartbeated.
    await db.update(generationJobEvents).set({ createdAt: old }).where(eq(generationJobEvents.jobId, stale.id));
    await db.update(generationJobEvents).set({ createdAt: new Date() }).where(eq(generationJobEvents.jobId, alive.id));

    const result = await recoverStaleJobs(5_000);
    expect(result).toEqual({ requeued: 1, failed: 0 });
    expect((await getJob(stale.id))?.status).toBe("QUEUED");
    expect((await getJob(stale.id))?.retryCount).toBe(1);
    expect((await getJob(alive.id))?.status).toBe("PROCESSING");
  });

  it("fails stale jobs that exhausted their retries", async () => {
    const db = await getDb();
    const job = await enqueueJob({ userId, jobType: "CHAPTER_GENERATION", payload: {}, idempotencyKey: "stale-3", maxRetries: 1 });
    await claimNextJob();
    await db.update(generationJobs).set({ startedAt: new Date(Date.now() - 60_000), retryCount: 1 }).where(eq(generationJobs.id, job.id));
    await db.update(generationJobEvents).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(generationJobEvents.jobId, job.id));

    const result = await recoverStaleJobs(5_000);
    expect(result).toEqual({ requeued: 0, failed: 1 });
    const fresh = await getJob(job.id);
    expect(fresh?.status).toBe("FAILED");
    expect(fresh?.errorMessage).toContain("retry limit");
    const failed = (await getJobEvents(job.id)).find((e) => e.eventType === "failed");
    expect(failed?.data.code).toBe("JOB_RETRY_EXHAUSTED");
  });

  it("getJob enforces ownership", async () => {
    const { id } = await enqueueJob({ userId, jobType: "STORY_GENERATION", payload: {}, idempotencyKey: "ownership-key-1" });
    expect(await getJob(id, "wrong-user-id")).toBeNull();
    expect(await getJob(id, userId)).toBeTruthy();
  });
});
