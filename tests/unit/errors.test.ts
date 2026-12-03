import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  AppError,
  ERROR_CATALOG,
  LEGACY_CODE_MAP,
  appError,
  buildErrorLogRecord,
  errorResponse,
  isAppError,
  isKnownErrorCode,
  newReferenceId,
  normalizeErrorCode,
  normalizeRequestId,
  redactString,
  redactValue,
  successResponse,
  toAppError,
} from "@/lib/errors";
import { ERROR_CATEGORIES } from "@/lib/errors/types";

describe("error catalog", () => {
  it("gives every code a status, a known category and a client-safe message", () => {
    const entries = Object.entries(ERROR_CATALOG);
    expect(entries.length).toBeGreaterThan(150);
    for (const [code, entry] of entries) {
      expect(code, "codes are upper snake case").toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(entry.status, code).toBeGreaterThanOrEqual(400);
      expect(entry.status, code).toBeLessThan(600);
      expect(ERROR_CATEGORIES, code).toContain(entry.category);
      expect(entry.message.length, code).toBeGreaterThan(15);
      expect(entry.message, code).not.toMatch(/stack|at Object\.|SELECT |INSERT /i);
    }
  });

  it("maps every legacy code to a catalog code", () => {
    for (const [legacy, mapped] of Object.entries(LEGACY_CODE_MAP)) {
      expect(isKnownErrorCode(mapped), `${legacy} -> ${mapped}`).toBe(true);
    }
    expect(normalizeErrorCode("stale_version")).toBe("VERSION_CONFLICT");
    expect(normalizeErrorCode("not_ready")).toBe("EXPORT_NOT_READY");
    expect(normalizeErrorCode("insufficient_credits")).toBe("INSUFFICIENT_CREDITS");
    expect(normalizeErrorCode("totally_unknown", "CONFLICT")).toBe("CONFLICT");
  });
});

describe("AppError", () => {
  it("takes status, category and defaults from the catalog", () => {
    const err = appError("PROJECT_NOT_FOUND");
    expect(err).toBeInstanceOf(AppError);
    expect(err.status).toBe(404);
    expect(err.category).toBe("not_found");
    expect(err.message).toBe(ERROR_CATALOG.PROJECT_NOT_FOUND.message);
    expect(err.retryable).toBe(false);
    expect(err.unknownCode).toBe(false);
    expect(err.referenceId).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("lets callers override the message, action and client-safe details", () => {
    const err = appError("INSUFFICIENT_CREDITS", {
      message: "Generating a chapter costs 1 credit, but you have 0 left.",
      action: "Upgrade your plan.",
      details: { required: 1, available: 0 },
      meta: { internalNote: "never sent to the client" },
    });
    expect(err.status).toBe(402);
    expect(err.details).toEqual({ required: 1, available: 0 });
    expect(err.toClient("req-1")).toEqual({
      code: "INSUFFICIENT_CREDITS",
      message: "Generating a chapter costs 1 credit, but you have 0 left.",
      category: "entitlement",
      status: 402,
      referenceId: err.referenceId,
      requestId: "req-1",
      timestamp: err.timestamp,
      action: "Upgrade your plan.",
      details: { required: 1, available: 0 },
    });
    expect(JSON.stringify(err.toClient())).not.toContain("never sent to the client");
  });

  it("falls back to INTERNAL_ERROR for an unknown code and records it server-side", () => {
    const err = appError("SOMETHING_MADE_UP");
    expect(err.code).toBe("INTERNAL_ERROR");
    expect(err.status).toBe(500);
    expect(err.unknownCode).toBe(true);
    expect(err.meta.unknownErrorCode).toBe("SOMETHING_MADE_UP");
  });

  it("reclassify keeps the reference ID, timestamp and cause", () => {
    const original = appError("DB_TABLE_MISSING", { meta: { table: "chapters" } });
    const next = original.reclassify("DB_MIGRATION_PENDING", { message: "A database migration is pending." });
    expect(next.code).toBe("DB_MIGRATION_PENDING");
    expect(next.referenceId).toBe(original.referenceId);
    expect(next.timestamp).toBe(original.timestamp);
    expect(next.meta.table).toBe("chapters");
    expect(next.message).toBe("A database migration is pending.");
  });
});

describe("toAppError classification", () => {
  it("passes an AppError through unchanged", () => {
    const original = appError("JOB_NOT_FOUND");
    const classified = toAppError(original, { operation: "reading a job" });
    expect(classified).toBe(original);
    expect(classified.meta.operation).toBe("reading a job");
  });

  it("turns a ZodError into field-level validation errors", () => {
    const schema = z.object({ email: z.string().email(), age: z.number().int() });
    const result = schema.safeParse({ email: "nope", age: 1.5 });
    expect(result.success).toBe(false);
    const err = toAppError(result.error);
    expect(err.code).toBe("VALIDATION_FAILED");
    expect(err.status).toBe(422);
    expect(err.details?.fields?.map((f) => f.field).sort()).toEqual(["age", "email"]);
  });

  it("names the missing fields when required fields are absent", () => {
    const schema = z.object({ title: z.string(), content: z.string() });
    const result = schema.safeParse({});
    const err = toAppError(result.error);
    expect(err.code).toBe("MISSING_REQUIRED_FIELD");
    expect(err.status).toBe(400);
    expect(err.message).toContain("title");
    expect(err.message).toContain("content");
  });

  it("classifies PostgreSQL failures from their SQLSTATE", () => {
    const cases: Array<[string, string, number, string]> = [
      ["23505", "DB_DUPLICATE_KEY", 409, "conflict"],
      ["23503", "DB_FOREIGN_KEY_VIOLATION", 409, "conflict"],
      ["23502", "DB_NOT_NULL_VIOLATION", 422, "validation"],
      ["42P01", "DB_TABLE_MISSING", 503, "database"],
      ["42703", "DB_COLUMN_MISSING", 503, "database"],
      ["28P01", "DB_AUTH_FAILED", 503, "database"],
      ["42501", "DB_PERMISSION_DENIED", 503, "database"],
      ["53300", "DB_POOL_EXHAUSTED", 503, "database"],
      ["57014", "DB_QUERY_FAILED", 500, "database"],
    ];
    for (const [sqlState, code, status, category] of cases) {
      const pgError = Object.assign(new Error("relation does not exist"), {
        name: "PostgresError",
        code: sqlState,
        severity: "ERROR",
        table: "chapters",
      });
      const err = toAppError(pgError, { operation: "saving a chapter", table: "chapters" });
      expect(err.code, sqlState).toBe(code);
      expect(err.status, sqlState).toBe(status);
      expect(err.category, sqlState).toBe(category);
      // The raw driver text stays server-side.
      expect(JSON.stringify(err.toClient())).not.toContain("relation does not exist");
    }
  });

  it("classifies connection failures from their OS error code", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED", syscall: "connect" });
    const err = toAppError(refused, { operation: "connecting to the database" });
    expect(err.code).toBe("DB_CONNECTION_FAILED");
    expect(err.status).toBe(503);
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain("127.0.0.1");
  });

  it("classifies AI provider HTTP failures", () => {
    const unauthorized = Object.assign(new Error("Request failed"), {
      name: "ProviderRequestError",
      status: 401,
      body: JSON.stringify({ error: { message: "Incorrect API key provided: sk-live-abcdef123456" } }),
    });
    const keyErr = toAppError(unauthorized, { provider: "openai", model: "gpt-4o", task: "CHAPTER_GENERATION" });
    expect(keyErr.code).toBe("AI_KEY_INVALID");
    expect(keyErr.status).toBe(502);
    expect(JSON.stringify(keyErr.toClient())).not.toContain("sk-live");

    const rateLimited = toAppError(Object.assign(new Error("429"), { name: "ProviderRequestError", status: 429, body: "{}" }), { provider: "openai" });
    expect(rateLimited.code).toBe("AI_RATE_LIMITED");
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.retryable).toBe(true);

    const outage = toAppError(Object.assign(new Error("503"), { name: "ProviderRequestError", status: 503, body: "upstream connect error" }), { provider: "openai" });
    expect(outage.code).toBe("AI_PROVIDER_UNAVAILABLE");
    expect(outage.retryable).toBe(true);
  });

  it("classifies file-system, abort and malformed-JSON failures", () => {
    const missing = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT", syscall: "open" });
    expect(toAppError(missing).code).toBe("FILE_NOT_FOUND");

    const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    const timeout = toAppError(abort, { operation: "calling the provider" });
    expect(timeout.code).toBe("UPSTREAM_TIMEOUT");
    expect(timeout.status).toBe(504);

    const badJson = new SyntaxError("Unexpected token < in JSON at position 0");
    expect(toAppError(badJson).code).toBe("INVALID_JSON");
  });

  it("normalizes legacy statused errors and keeps authored messages", () => {
    const legacy = Object.assign(new Error("Chapter was modified. Please reload."), { name: "HttpError", status: 409, code: "stale_version" });
    const err = toAppError(legacy);
    expect(err.code).toBe("VERSION_CONFLICT");
    expect(err.status).toBe(409);
    expect(err.message).toBe("Chapter was modified. Please reload.");

    const thirdParty = Object.assign(new Error("request rejected: password=hunter2"), { status: 400 });
    const scrubbed = toAppError(thirdParty);
    expect(scrubbed.code).toBe("INVALID_REQUEST");
    expect(scrubbed.message).not.toContain("hunter2");
    expect(scrubbed.message).toContain("[redacted]");

    // A third-party 5xx message is never shown: only the catalog message is used.
    const upstream = Object.assign(new Error("upstream said: user ada@example.com token=abcdef123456"), { status: 502 });
    expect(toAppError(upstream).message).toBe(ERROR_CATALOG.UPSTREAM_ERROR.message);
  });

  it("names the operation for an unknown failure and hides the raw message", () => {
    const err = toAppError(new TypeError("Cannot read properties of undefined (reading 'id')"), { operation: "saving a chapter" });
    expect(err.code).toBe("INTERNAL_ERROR");
    expect(err.status).toBe(500);
    expect(err.message).toContain("saving a chapter");
    expect(err.message).toContain("TypeError");
    expect(err.message).not.toContain("Cannot read properties");
    expect(err.meta.internalMessage).toContain("Cannot read properties");
  });

  it("classifies non-Error throws", () => {
    expect(toAppError("boom", { operation: "testing" }).code).toBe("INTERNAL_ERROR");
    expect(toAppError(null, { operation: "testing" }).code).toBe("INTERNAL_ERROR");
    expect(toAppError({ status: 404, code: "not_found" }).code).toBe("RESOURCE_NOT_FOUND");
  });
});

describe("response envelope", () => {
  it("returns the documented failure envelope and headers", async () => {
    const err = appError("PROJECT_NOT_FOUND", { details: { projectId: "abc" } });
    const res = errorResponse(err.withReferenceId("req-12345678"), { requestId: "req-12345678", referenceId: "req-12345678" });
    expect(res.status).toBe(404);
    expect(res.headers.get("x-request-id")).toBe("req-12345678");
    expect(res.headers.get("x-reference-id")).toBe("req-12345678");
    expect(res.headers.get("x-error-code")).toBe("PROJECT_NOT_FOUND");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.success).toBe(false);
    expect(body.requestId).toBe("req-12345678");
    expect(body.error).toMatchObject({
      code: "PROJECT_NOT_FOUND",
      category: "not_found",
      status: 404,
      referenceId: "req-12345678",
      requestId: "req-12345678",
      details: { projectId: "abc" },
    });
    expect(typeof body.error.timestamp).toBe("string");
    expect(body.error).not.toHaveProperty("stack");
    expect(body.error).not.toHaveProperty("meta");
  });

  it("adds Retry-After on rate-limit responses", async () => {
    const err = appError("AUTH_RATE_LIMITED", { details: { retryAfterSeconds: 42 } });
    const res = errorResponse(err, { requestId: "req-rate-1234" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("42");
  });

  it("returns the documented success envelope", async () => {
    const res = successResponse({ project: { id: "p1" } }, "req-success-1");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("req-success-1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true, success: true, data: { project: { id: "p1" } }, requestId: "req-success-1" });
  });

  it("accepts only safe inbound request IDs", () => {
    expect(normalizeRequestId("abc12345")).toBe("abc12345");
    expect(normalizeRequestId("  req_12345678  ")).toBe("req_12345678");
    expect(normalizeRequestId("bad id with spaces")).toMatch(/^[0-9a-f-]{36}$/i);
    expect(normalizeRequestId("<script>alert(1)</script>")).toMatch(/^[0-9a-f-]{36}$/i);
    expect(normalizeRequestId(null)).toMatch(/^[0-9a-f-]{36}$/i);
    expect(newReferenceId()).not.toBe(newReferenceId());
  });
});

describe("redaction", () => {
  it("scrubs credentials, tokens and PII from strings", () => {
    expect(redactString("postgres://taleora:s3cr3t@db.example.com:5432/taleora")).toBe("postgres://***:***@db.example.com:5432/taleora");
    expect(redactString("Authorization: Bearer abcdefghijklmnop")).toContain("[redacted]");
    expect(redactString("key sk-proj-ABCDEFGHIJKLMNOP")).toContain("[redacted-api-key]");
    expect(redactString("password=hunter2")).toBe("password=[redacted]");
    expect(redactString("taleora_session=abcdef123456; Path=/")).toContain("[redacted]");
    expect(redactString("contact ada.lovelace@example.com")).toBe("contact a***@example.com");
  });

  it("scrubs sensitive keys and manuscript content from objects", () => {
    const redacted = redactValue({
      password: "hunter2",
      passwordHash: "$argon2id$...",
      apiKeyEncrypted: "v1:abc",
      sessionToken: "tok",
      text: "Elias crossed the mountain pass.",
      nested: { authorization: "Bearer xyz", safe: 1 },
      list: [{ token: "t" }, "plain"],
    }) as any;
    expect(redacted.password).toBe("[redacted]");
    expect(redacted.passwordHash).toBe("[redacted]");
    expect(redacted.apiKeyEncrypted).toBe("[redacted]");
    expect(redacted.sessionToken).toBe("[redacted]");
    // Manuscript content is replaced by its size, never logged verbatim.
    expect(redacted.text).toBe("[content 32 chars]");
    expect(JSON.stringify(redacted)).not.toContain("Elias crossed");
    expect(redacted.nested.authorization).toBe("[redacted]");
    expect(redacted.nested.safe).toBe(1);
    expect(redacted.list[0].token).toBe("[redacted]");
    expect(redacted.list[1]).toBe("plain");
  });

  it("keeps secrets out of the diagnostic log record", () => {
    const err = appError("DB_CONNECTION_FAILED", { meta: { databaseUrl: "postgres://u:p@h/db", internalMessage: "password=hunter2" } });
    const record = buildErrorLogRecord(err, { requestId: "req-log-1234", route: "GET /api/v1/projects" });
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("u:p@h");
    expect(record.code).toBe("DB_CONNECTION_FAILED");
    expect(record.requestId).toBe("req-log-1234");
    expect(record.referenceId).toBe(err.referenceId);
  });
});

describe("isAppError", () => {
  it("recognizes AppError instances only", () => {
    expect(isAppError(appError("CONFLICT"))).toBe(true);
    expect(isAppError(new Error("x"))).toBe(false);
    expect(isAppError({ code: "CONFLICT" })).toBe(false);
  });
});
