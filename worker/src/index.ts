/**
 * Taleora worker — drains the generation_jobs table and processes jobs.
 *
 * Architecture: the worker polls `generation_jobs` (claiming atomically), processes and
 * persists results, records events (which double as heartbeats), and retries only
 * failures that can succeed on a retry.
 *
 * Error policy:
 *   - every failure is classified into an AppError (code, HTTP-independent category,
 *     client-safe message, reference ID);
 *   - the client-safe message, code and reference ID are stored on the job; the raw
 *     exception and stack trace go to the server log only;
 *   - non-retryable failures (configuration, validation, missing records, provider
 *     credits, content policy) fail immediately instead of burning retries;
 *   - retryable failures are re-queued up to the job's retry limit, after which the job
 *     is marked FAILED with JOB_RETRY_EXHAUSTED.
 *
 * Usage: npm run worker
 */
import "dotenv/config";
import { getDb, closeDb, runMigrations } from "@/lib/db";
import { claimNextJob, completeJob, failJob, incrementRetry, recordJobEvent, updateJobProgress, recoverStaleJobs } from "@/lib/jobs/service";
import { log } from "@/lib/logging";
import { appError, logError, toAppError } from "@/lib/errors";
import { reportEnvIssues } from "@/lib/env";
import { isPermanentFailure, retryBackoffMs, retryExhaustedError } from "./retry-policy";
import {
  processOutlineGeneration,
  processChapterGeneration,
  processContinueWriting,
  processHumanization,
  processCharacterGeneration,
  processMemoryExtraction,
  processContinuityCheck,
  processStoryAnalysis,
  processStoryGeneration,
  processExport,
  processCoverGeneration,
} from "./processors";

const POLL_MS = parseInt(process.env.WORKER_POLL_INTERVAL_MS ?? "1500", 10);
const LEASE_MS = parseInt(process.env.WORKER_LEASE_MS ?? "120000", 10);
const MAX_RETRIES = parseInt(process.env.WORKER_MAX_RETRIES ?? "3", 10);
const HEARTBEAT_MS = parseInt(process.env.WORKER_HEARTBEAT_MS ?? "30000", 10);

const dispatch: Record<string, (job: any) => Promise<Record<string, unknown>>> = {
  OUTLINE_GENERATION: processOutlineGeneration,
  CHAPTER_GENERATION: processChapterGeneration,
  CONTINUE_WRITING: processContinueWriting,
  HUMANIZATION: processHumanization,
  CHARACTER_GENERATION: processCharacterGeneration,
  MEMORY_EXTRACTION: processMemoryExtraction,
  CONTINUITY_CHECK: processContinuityCheck,
  STORY_ANALYSIS: processStoryAnalysis,
  STORY_GENERATION: processStoryGeneration,
  DOCUMENT_EXPORT: processExport,
  COVER_GENERATION: processCoverGeneration,
};

let shuttingDown = false;
process.on("SIGTERM", () => { shuttingDown = true; log.info("worker received SIGTERM", { shuttingDown: true }); });
process.on("SIGINT", () => { shuttingDown = true; log.info("worker received SIGINT", { shuttingDown: true }); });

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }


async function processJob(job: any) {
  const handler = dispatch[job.jobType];
  if (!handler) {
    await failJob(job.id, appError("JOB_NO_PROCESSOR", {
      message: `No processor is registered for the job type "${job.jobType}", so this job could not be run.`,
      meta: { jobType: job.jobType },
    }));
    return;
  }

  const heartbeat = setInterval(() => {
    recordJobEvent(job.id, "heartbeat", {}).catch(() => { /* the job loop reports DB failures */ });
  }, HEARTBEAT_MS);

  const startedAt = Date.now();
  try {
    await updateJobProgress(job.id, 5, "started");
    const result = await handler(job);
    await recordJobEvent(job.id, "processing:complete", { result });
    const completed = await completeJob(job.id, result ?? {});
    if (completed) {
      log.info("job completed", { jobId: job.id, jobType: job.jobType, durationMs: Date.now() - startedAt });
    } else {
      // The user cancelled the job while it was running: the cancellation stands.
      log.info("job finished after it was cancelled or closed; state left unchanged", { jobId: job.id, jobType: job.jobType, durationMs: Date.now() - startedAt });
    }
  } catch (err) {
    const appErr = toAppError(err, { operation: `processing a ${job.jobType} job`, jobId: job.id });
    logError(appErr, { jobId: job.id, extra: { jobType: job.jobType, retryCount: job.retryCount, maxRetries: job.maxRetries }, durationMs: Date.now() - startedAt });

    if (appErr.code === "JOB_CANCELLED") {
      // The job was cancelled: never overwrite CANCELLED with FAILED.
      await recordJobEvent(job.id, "cancelled", { status: "CANCELLED", message: appErr.message });
      log.info("job stopped because it was cancelled", { jobId: job.id, jobType: job.jobType });
      return;
    }

    const maxRetries = Number.isInteger(job.maxRetries) ? job.maxRetries : MAX_RETRIES;
    const attemptsUsed = job.retryCount + 1;

    if (isPermanentFailure(appErr)) {
      // Fail now with the real cause instead of retrying something that cannot succeed.
      await failJob(job.id, appErr, { retryable: false });
      log.warn("job failed permanently", { jobId: job.id, jobType: job.jobType, code: appErr.code, attempts: attemptsUsed });
      return;
    }
    if (attemptsUsed > maxRetries) {
      await failJob(job.id, retryExhaustedError(appErr, attemptsUsed, maxRetries), { retryable: false });
      log.warn("job retry limit reached", { jobId: job.id, jobType: job.jobType, code: appErr.code, attempts: attemptsUsed, maxRetries });
      return;
    }

    const retryCount = await incrementRetry(job.id);
    if (retryCount === null) {
      log.info("job was no longer PROCESSING when its retry was recorded; state left unchanged", { jobId: job.id, jobType: job.jobType, code: appErr.code });
      return;
    }
    const backoffMs = retryBackoffMs(retryCount);
    log.info("job re-queued for retry", { jobId: job.id, jobType: job.jobType, code: appErr.code, retryCount, maxRetries, backoffMs });
    await sleep(backoffMs);
  } finally {
    clearInterval(heartbeat);
  }
}

async function main() {
  log.info("worker starting", { pollMs: POLL_MS, leaseMs: LEASE_MS, maxRetries: MAX_RETRIES });
  // Report missing / invalid environment variables before anything depends on them.
  reportEnvIssues(process.env, { service: "worker" });
  await getDb();
  try {
    await runMigrations();
    log.info("database migrations are up to date");
  } catch (err) {
    const appErr = toAppError(err, { operation: "applying database migrations" });
    logError(appErr, { extra: { phase: "worker startup" } });
  }
  const recovered = await recoverStaleJobs(LEASE_MS);
  if (recovered.requeued > 0 || recovered.failed > 0) log.info("recovered stale jobs", recovered);

  while (!shuttingDown) {
    let claimed = null;
    try {
      claimed = await claimNextJob();
    } catch (err) {
      const appErr = toAppError(err, { operation: "claiming the next generation job" });
      logError(appErr, { extra: { phase: "worker poll" } });
      await sleep(POLL_MS);
      continue;
    }
    if (!claimed) {
      await sleep(POLL_MS);
      continue;
    }
    if (shuttingDown) break;
    await processJob(claimed).catch(async (err) => {
      // processJob handles its own errors; this only catches failures of the bookkeeping
      // itself (for example the database going away mid-job).
      const appErr = toAppError(err, { operation: "recording the outcome of a generation job", jobId: claimed.id });
      logError(appErr, { jobId: claimed.id, extra: { jobType: claimed.jobType, phase: "worker bookkeeping" } });
      try { await failJob(claimed.id, appErr); } catch { /* the database is unreachable; the stale-job recovery will pick it up */ }
    });
  }
  log.info("worker shutting down");
  await closeDb();
  process.exit(0);
}

main().catch((err) => {
  const appErr = toAppError(err, { operation: "starting the worker" });
  logError(appErr, { extra: { phase: "worker startup" } });
  process.exit(1);
});
