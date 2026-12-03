/**
 * Central error classifier.
 *
 * `toAppError` is the one place where an arbitrary thrown value becomes a classified
 * AppError. Order of classification:
 *
 *   1. AppError                      → already classified
 *   2. ZodError                      → field-level validation failure
 *   3. File-system error             → storage classification
 *   4. Database / Drizzle error      → SQLSTATE-driven classification
 *   5. AI provider error             → provider status / transport classification
 *   6. Abort / timeout               → upstream timeout
 *   7. Statused error (ours or 3rd-party) → normalized legacy code
 *   8. Anything else                 → INTERNAL_ERROR naming the failed operation
 *
 * The raw exception, its message and (in protected logs) its stack trace are attached
 * as server-only metadata; they are never serialized into an HTTP response.
 */
import { ZodError } from "zod";
import { AppError, isAppError } from "./app-error";
import { normalizeErrorCode, type ErrorCode } from "./catalog";
import { classifyAIError } from "./classifiers/ai";
import { classifyDatabaseError, isDatabaseError } from "./classifiers/database";
import { sanitizeClientMessage } from "./redact";
import type { FieldIssue } from "./types";

export interface ClassifyContext {
  /** Human description of what was being attempted, e.g. "user registration". */
  operation?: string;
  /** Route template, e.g. "POST /api/v1/auth/register". */
  route?: string;
  method?: string;
  userId?: string | null;
  jobId?: string | null;
  provider?: string;
  model?: string;
  task?: string;
  dbOperation?: string;
  table?: string;
  /** Extra server-only diagnostics to attach. */
  meta?: Record<string, unknown>;
}

/** Error classes authored inside Taleora whose messages are known to be client-safe. */
const AUTHORED_ERROR_NAMES = new Set(["AppError", "HttpError", "AuthError", "RouterError", "EntitlementError", "JobConflict"]);

const STATUS_TO_CODE: Record<number, ErrorCode> = {
  400: "INVALID_REQUEST",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "RESOURCE_NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  422: "VALIDATION_FAILED",
  429: "RATE_LIMITED",
  500: "INTERNAL_ERROR",
  502: "UPSTREAM_ERROR",
  503: "SERVICE_UNAVAILABLE",
  504: "UPSTREAM_TIMEOUT",
};

const FS_CODES: Record<string, ErrorCode> = {
  ENOENT: "FILE_NOT_FOUND",
  EACCES: "FILE_STORAGE_FAILED",
  EPERM: "FILE_STORAGE_FAILED",
  ENOSPC: "FILE_STORAGE_FAILED",
  EROFS: "FILE_STORAGE_FAILED",
  EISDIR: "FILE_STORAGE_FAILED",
  ENOTDIR: "FILE_STORAGE_FAILED",
  EMFILE: "FILE_STORAGE_FAILED",
  ENAMETOOLONG: "FILE_STORAGE_FAILED",
};

const FS_MESSAGES: Partial<Record<ErrorCode, string>> = {
  FILE_NOT_FOUND: "The requested file does not exist on the server.",
  FILE_STORAGE_FAILED: "The file could not be written to or read from server storage.",
};

/** Convert Zod issues into client-safe field issues. */
export function zodIssuesToFields(error: ZodError): FieldIssue[] {
  return error.issues.map((issue) => ({
    field: issue.path.length ? issue.path.map((p) => String(p)).join(".") : "(root)",
    message: issue.message,
    code: issue.code,
  }));
}

function isMissingFieldIssue(issue: { code?: string; received?: unknown }): boolean {
  return issue.code === "invalid_type" && issue.received === "undefined";
}

export function zodToAppError(error: ZodError, ctx: ClassifyContext = {}): AppError {
  const fields = zodIssuesToFields(error);
  const missing = error.issues.filter(isMissingFieldIssue);
  const meta = {
    ...(ctx.meta ?? {}),
    operation: ctx.operation ?? null,
    route: ctx.route ?? null,
    zodIssues: error.issues.map((i) => ({ path: i.path.join("."), code: i.code, message: i.message })),
  };

  if (missing.length > 0 && missing.length === error.issues.length) {
    const names = missing.map((i) => (i.path.length ? i.path.map(String).join(".") : "request body"));
    return new AppError({
      code: "MISSING_REQUIRED_FIELD",
      message: `The following required field${names.length === 1 ? " is" : "s are"} missing: ${names.join(", ")}.`,
      action: "Fill in all required fields and try again.",
      details: { fields },
      meta,
      cause: error,
    });
  }

  const summary = fields
    .slice(0, 4)
    .map((f) => `${f.field}: ${f.message}`)
    .join("; ");
  return new AppError({
    code: "VALIDATION_FAILED",
    message: fields.length === 1
      ? `The field "${fields[0].field}" is invalid: ${fields[0].message}`
      : `${fields.length} fields contain invalid values (${summary}${fields.length > 4 ? "; …" : ""}).`,
    details: { fields },
    meta,
    cause: error,
  });
}

function isAbortLike(err: unknown): boolean {
  const e = err as { name?: string; code?: string; message?: string } | null;
  if (!e) return false;
  if (e.name === "AbortError" || e.name === "TimeoutError" || e.code === "ABORT_ERR") return true;
  return typeof e.message === "string" && /operation was aborted|request timed out/i.test(e.message);
}

function isFileSystemError(err: unknown): boolean {
  const e = err as { code?: string; syscall?: string } | null;
  return !!e && typeof e.code === "string" && e.code in FS_CODES;
}

/** Classify any thrown value into an AppError. */
export function toAppError(err: unknown, ctx: ClassifyContext = {}): AppError {
  const baseMeta: Record<string, unknown> = {
    ...(ctx.meta ?? {}),
    operation: ctx.operation ?? null,
    route: ctx.route ?? null,
    method: ctx.method ?? null,
    userId: ctx.userId ?? null,
    jobId: ctx.jobId ?? null,
  };

  // 1. Already classified.
  if (isAppError(err)) {
    return err.withMeta(baseMeta);
  }

  // 2. Schema validation.
  if (err instanceof ZodError) {
    return zodToAppError(err, ctx);
  }

  const e = err as { name?: string; message?: string; code?: string | number; status?: number; statusCode?: number; body?: string } | null;
  const name = typeof e?.name === "string" ? e.name : "";
  const message = typeof e?.message === "string" ? e.message : String(err);

  // 3. File-system errors (ENOENT, EACCES, ENOSPC, …). Checked before the database
  //    classifier because Node file errors and pg driver errors share the same shape
  //    (`code` + `syscall`), and a missing export file must never be reported as a
  //    database failure. OS codes never collide with a 5-character SQLSTATE.
  if (isFileSystemError(err)) {
    const code = FS_CODES[String(e?.code)];
    return new AppError({
      code,
      message: FS_MESSAGES[code] ?? "The file operation failed on the server.",
      meta: { ...baseMeta, fsCode: e?.code, fsSyscall: (err as { syscall?: string }).syscall ?? null, internalMessage: message },
      cause: err,
    });
  }

  // 4. Database / Drizzle.
  if (isDatabaseError(err)) {
    return classifyDatabaseError(err, { operation: ctx.operation, table: ctx.table, dbOperation: ctx.dbOperation }).withMeta(baseMeta);
  }

  // 4. AI provider errors (ProviderRequestError and friends carry `status` + `body`).
  if (name === "ProviderRequestError" || (typeof e?.status === "number" && typeof e?.body === "string" && !AUTHORED_ERROR_NAMES.has(name))) {
    return classifyAIError(err, { provider: ctx.provider, model: ctx.model, task: ctx.task, operation: ctx.operation }).withMeta(baseMeta);
  }

  // 6. Abort / timeout.
  if (isAbortLike(err)) {
    return new AppError({
      code: "UPSTREAM_TIMEOUT",
      message: "The operation was aborted because it exceeded the allowed time.",
      meta: { ...baseMeta, internalMessage: message },
      cause: err,
    });
  }

  // Malformed JSON reaching a JSON.parse call outside parseBody.
  if (name === "SyntaxError" && /JSON/i.test(message)) {
    return new AppError({ code: "INVALID_JSON", meta: { ...baseMeta, internalMessage: message }, cause: err });
  }

  // 7. Errors that already carry a status (legacy HttpError, AuthError, RouterError, …).
  const status = typeof e?.status === "number" ? e.status : typeof e?.statusCode === "number" ? e.statusCode : undefined;
  if (status !== undefined && status >= 400 && status <= 599) {
    const authored = AUTHORED_ERROR_NAMES.has(name);
    const fallback = STATUS_TO_CODE[status] ?? "INTERNAL_ERROR";
    const code = typeof e?.code === "string" ? normalizeErrorCode(e.code, fallback) : fallback;
    return new AppError({
      code,
      // Authored messages are client-safe. Third-party messages are only trusted for 4xx and are scrubbed.
      message: authored ? message : status < 500 ? sanitizeClientMessage(message) : undefined,
      status,
      meta: { ...baseMeta, legacyErrorName: name, internalMessage: message },
      cause: err,
    });
  }

  // 8. Unknown failure: name the operation and the error class so the message is still specific.
  const errorLabel = name || "error";
  const operation = ctx.operation ?? "this operation";
  return new AppError({
    code: "INTERNAL_ERROR",
    message: `Taleora could not complete ${operation} because of an unexpected ${errorLabel}.`,
    action: "Try again. If the problem persists, share the reference ID with support.",
    meta: { ...baseMeta, internalMessage: message, errorName: errorLabel },
    cause: err,
  });
}
