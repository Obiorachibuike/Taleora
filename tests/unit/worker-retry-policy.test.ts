import { describe, it, expect } from "vitest";
import { appError, toAppError } from "@/lib/errors";
import { PERMANENT_CODES, isPermanentFailure, retryBackoffMs, retryExhaustedError } from "../../worker/src/retry-policy";

describe("worker retry policy", () => {
  it("fails immediately on configuration, credential, billing, policy and payload errors", () => {
    for (const code of [
      "AI_KEY_MISSING",
      "AI_KEY_INVALID",
      "AI_INSUFFICIENT_CREDITS",
      "AI_CONTENT_FILTERED",
      "AI_NOT_CONFIGURED",
      "ENCRYPTION_KEY_MISSING",
      "FILE_STORAGE_UNSUPPORTED",
      "FILE_STORAGE_AUTH_FAILED",
      "JOB_PAYLOAD_INVALID",
      "JOB_NO_PROCESSOR",
      "JOB_CANCELLED",
    ]) {
      const err = appError(code);
      expect(isPermanentFailure(err), code).toBe(true);
    }
  });

  it("retries transient provider, storage, network and database failures", () => {
    for (const code of ["AI_PROVIDER_UNAVAILABLE", "AI_PROVIDER_TIMEOUT", "AI_RATE_LIMITED", "FILE_STORAGE_UNAVAILABLE", "DB_CONNECTION_FAILED", "DB_POOL_EXHAUSTED", "UPSTREAM_TIMEOUT", "NETWORK_ERROR"]) {
      const err = appError(code);
      expect(isPermanentFailure(err), code).toBe(false);
    }
  });

  it("does not retry a non-retryable 4xx, but does retry rate limiting", () => {
    expect(isPermanentFailure(appError("VALIDATION_FAILED"))).toBe(true);
    expect(isPermanentFailure(appError("PROJECT_NOT_FOUND"))).toBe(true);
    expect(isPermanentFailure(appError("INSUFFICIENT_CREDITS"))).toBe(true);
    expect(isPermanentFailure(appError("VERSION_CONFLICT"))).toBe(true);
    expect(isPermanentFailure(appError("RATE_LIMITED"))).toBe(false);
  });

  it("retries an unexpected 500 even when it is not marked retryable", () => {
    expect(isPermanentFailure(appError("INTERNAL_ERROR"))).toBe(false);
    expect(isPermanentFailure(appError("AI_EMPTY_RESPONSE"))).toBe(false);
    expect(isPermanentFailure(appError("AI_PROVIDER_ERROR"))).toBe(false);
  });

  it("classifies raw exceptions before deciding", () => {
    const timeout = toAppError(Object.assign(new Error("aborted"), { name: "AbortError" }), { operation: "calling the provider" });
    expect(isPermanentFailure(timeout)).toBe(false);

    const badPayload = toAppError(new SyntaxError("Unexpected token in JSON"), { operation: "reading the job payload" });
    expect(badPayload.code).toBe("INVALID_JSON");
    expect(isPermanentFailure(badPayload)).toBe(true);
  });

  it("every permanent code exists in the error catalog", async () => {
    const { isKnownErrorCode } = await import("@/lib/errors");
    for (const code of PERMANENT_CODES) expect(isKnownErrorCode(code), code).toBe(true);
  });

  it("backs off exponentially and caps at 8 seconds", () => {
    expect(retryBackoffMs(0)).toBe(1000);
    expect(retryBackoffMs(1)).toBe(2000);
    expect(retryBackoffMs(2)).toBe(4000);
    expect(retryBackoffMs(3)).toBe(8000);
    expect(retryBackoffMs(10)).toBe(8000);
    expect(retryBackoffMs(-1)).toBe(1000);
  });

  it("reports retry exhaustion with the last failure and the same reference ID", () => {
    const last = appError("AI_PROVIDER_UNAVAILABLE");
    const exhausted = retryExhaustedError(last, 4, 3);
    expect(exhausted.code).toBe("JOB_RETRY_EXHAUSTED");
    expect(exhausted.referenceId).toBe(last.referenceId);
    expect(exhausted.message).toContain("4 time(s)");
    expect(exhausted.message).toContain("retry limit (3)");
    expect(exhausted.message).toContain(last.message);
    expect(exhausted.retryable).toBe(false);
  });
});
