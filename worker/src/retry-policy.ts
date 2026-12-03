/**
 * Worker retry policy — kept in its own module so it can be unit-tested without
 * starting the worker loop.
 */
import type { AppError } from "@/lib/errors";

/** Failures that will fail identically on every retry. */
export const PERMANENT_CODES = new Set([
  "AI_KEY_MISSING",
  "AI_KEY_INVALID",
  "AI_INSUFFICIENT_CREDITS",
  "AI_MODEL_UNAVAILABLE",
  "AI_CONTEXT_WINDOW_EXCEEDED",
  "AI_CONTENT_FILTERED",
  "AI_PROMPT_REJECTED",
  "AI_NOT_CONFIGURED",
  "AI_PROVIDER_DISABLED",
  "AI_MODEL_DISABLED",
  "AI_TASK_UNSUPPORTED",
  "AI_MODEL_NOT_FOUND",
  "AI_PROVIDER_NOT_FOUND",
  "AI_IMAGE_NOT_SUPPORTED",
  "AI_STREAMING_NOT_SUPPORTED",
  "ENCRYPTION_KEY_MISSING",
  "ENCRYPTION_KEY_INVALID",
  "FILE_STORAGE_NOT_CONFIGURED",
  "FILE_STORAGE_UNSUPPORTED",
  "FILE_STORAGE_AUTH_FAILED",
  "JOB_PAYLOAD_INVALID",
  "JOB_NO_PROCESSOR",
  "JOB_CANCELLED",
  "VALIDATION_FAILED",
  "MISSING_REQUIRED_FIELD",
  "INVALID_JSON",
]);

/**
 * A failure is permanent when retrying cannot change the outcome:
 *   - it is listed above (configuration, credentials, billing, policy, bad payload), or
 *   - it is a non-retryable 4xx other than rate limiting (validation, not found,
 *     entitlement, conflict).
 * Everything else — 5xx, 429, network and provider outages — is retried.
 */
export function isPermanentFailure(err: Pick<AppError, "code" | "retryable" | "status">): boolean {
  if (PERMANENT_CODES.has(err.code)) return true;
  return !err.retryable && err.status < 500 && err.status !== 429;
}

/** Exponential backoff, capped at 8 seconds. */
export function retryBackoffMs(retryCount: number): number {
  return Math.min(1000 * 2 ** Math.max(0, retryCount), 8000);
}

/** The error stored when a job used up its retries. */
export function retryExhaustedError(err: AppError, attemptsUsed: number, maxRetries: number): AppError {
  return err.reclassify("JOB_RETRY_EXHAUSTED", {
    message: `This generation failed ${attemptsUsed} time(s) and reached the retry limit (${maxRetries}). Last failure: ${err.message}`,
    action: "Review the failure reason, fix the cause, then start a new generation.",
    // Retrying the same request will not help: the user has to start a new generation.
    retryable: false,
  });
}
