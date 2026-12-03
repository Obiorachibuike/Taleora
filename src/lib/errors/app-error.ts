/**
 * AppError — the single error type used across Taleora's server code.
 *
 * An AppError always knows:
 *   - its catalog code (which fixes HTTP status + category),
 *   - a human-readable, actionable message,
 *   - a reference ID that ties it to the server-side diagnostic record,
 *   - a timestamp,
 *   - client-safe details (validation fields, job ids, …),
 *   - server-only metadata (never serialized to clients).
 */
import { catalogEntry, isKnownErrorCode, normalizeErrorCode, type ErrorCode } from "./catalog";
import { newReferenceId } from "./ids";
import type { ClientError, ErrorCategory, ErrorDetails, LogLevel } from "./types";

export interface AppErrorInit {
  code: string;
  /** Overrides the catalog message. Must remain client-safe. */
  message?: string;
  /** Overrides the catalog corrective action. */
  action?: string;
  status?: number;
  category?: ErrorCategory;
  /** Client-safe structured details. */
  details?: ErrorDetails | null;
  /** Server-only diagnostics (never sent to clients). */
  meta?: Record<string, unknown>;
  cause?: unknown;
  referenceId?: string;
  retryable?: boolean;
  logLevel?: LogLevel;
  /** Original, potentially sensitive message. Logged server-side only. */
  internalMessage?: string;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  /** The code exactly as supplied by the caller (may be a legacy code). */
  readonly rawCode: string;
  readonly status: number;
  readonly category: ErrorCategory;
  readonly action?: string;
  readonly details?: ErrorDetails;
  readonly meta: Record<string, unknown>;
  readonly referenceId: string;
  readonly timestamp: string;
  readonly retryable: boolean;
  readonly logLevel: LogLevel;
  /** True when the code was not found in the catalog. */
  readonly unknownCode: boolean;
  /** Backing field for the `cause` accessor (reading `this.cause` would recurse). */
  readonly #cause: unknown;

  constructor(init: AppErrorInit) {
    const known = isKnownErrorCode(init.code);
    const code = normalizeErrorCode(init.code);
    const def = catalogEntry(code);
    const message = init.message ?? def.message;
    super(message);
    this.name = "AppError";
    this.code = code;
    this.rawCode = init.code;
    this.unknownCode = !known;
    this.status = init.status ?? def.status;
    this.category = init.category ?? def.category;
    this.action = init.action ?? def.action;
    this.details = init.details ?? undefined;
    this.meta = { ...(init.meta ?? {}) };
    if (!known) this.meta.unknownErrorCode = init.code;
    if (init.internalMessage) this.meta.internalMessage = init.internalMessage;
    this.referenceId = init.referenceId ?? newReferenceId();
    this.timestamp = new Date().toISOString();
    this.retryable = init.retryable ?? def.retryable ?? false;
    this.logLevel = init.logLevel ?? def.logLevel ?? (this.status >= 500 ? "error" : "warn");
    this.#cause = init.cause;
  }

  /** Expected, user-correctable problems (4xx) vs. unexpected server failures (5xx). */
  get isOperational(): boolean {
    return this.status < 500;
  }

  /** The original error, when one was supplied. Non-enumerable, like `Error.cause`. */
  get cause(): unknown {
    return this.#cause;
  }

  /**
   * Attach the reference ID chosen by the request boundary. The boundary's ID wins so
   * that the ID in the HTTP response, the `X-Request-Id` header and the server log all
   * match for a single request.
   */
  withReferenceId(referenceId: string): this {
    (this as { referenceId: string }).referenceId = referenceId;
    return this;
  }

  /** Merge additional server-only diagnostics. */
  withMeta(meta: Record<string, unknown>): this {
    Object.assign(this.meta, meta);
    return this;
  }

  /** Replace the client-safe details. */
  withDetails(details: ErrorDetails | null): this {
    (this as { details?: ErrorDetails }).details = details ?? undefined;
    return this;
  }

  /** Replace the user-facing message / action (used by async enrichment, e.g. schema diagnosis). */
  withClientMessage(message: string, action?: string): this {
    (this as { message: string }).message = message;
    if (action !== undefined) (this as { action?: string }).action = action;
    return this;
  }

  /**
   * Return a new AppError with a different catalog code while keeping the same
   * reference ID, timestamp, cause and server metadata. Used by async enrichment
   * (for example when a missing table turns out to be a pending migration).
   */
  reclassify(code: string, init: { message?: string; action?: string; details?: ErrorDetails | null; meta?: Record<string, unknown>; status?: number; retryable?: boolean } = {}): AppError {
    return new AppError({
      code,
      message: init.message,
      action: init.action,
      status: init.status,
      details: init.details === undefined ? this.details : init.details,
      meta: { ...this.meta, ...(init.meta ?? {}) },
      cause: this.cause,
      referenceId: this.referenceId,
      retryable: init.retryable ?? this.retryable,
    });
  }

  /** Build the client-facing error object. Never includes stack traces or server metadata. */
  toClient(requestId?: string): ClientError {
    const out: ClientError = {
      code: this.code,
      message: this.message,
      category: this.category,
      status: this.status,
      referenceId: this.referenceId,
      timestamp: this.timestamp,
    };
    if (requestId) out.requestId = requestId;
    if (this.action) out.action = this.action;
    if (this.retryable) out.retryable = true;
    if (this.details && Object.keys(this.details).length > 0) out.details = this.details;
    return out;
  }

  toJSON(): ClientError {
    return this.toClient();
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

/** Create an AppError. `code` should come from the catalog; unknown codes fall back to INTERNAL_ERROR. */
export function appError(code: string, init: Omit<AppErrorInit, "code"> = {}): AppError {
  return new AppError({ code, ...init });
}

/** Throw helper for guard clauses. */
export function fail(code: string, init: Omit<AppErrorInit, "code"> = {}): never {
  throw new AppError({ code, ...init });
}
