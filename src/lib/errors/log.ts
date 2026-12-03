/**
 * Structured error logging.
 *
 * Every classified error is written to the server log as a single JSON line that
 * contains the error code, reference ID, request ID, route, method, category, status,
 * the original exception (with stack trace) and the relevant database / AI / job
 * context. The same reference ID is returned to the client, so a user-reported error
 * can always be traced to its diagnostic record.
 *
 * Secrets never reach the log: all values pass through the redaction layer, which
 * removes passwords, API keys, tokens, cookies, connection-string credentials,
 * email addresses and manuscript content.
 */
import { AppError, isAppError } from "./app-error";
import { toAppError } from "./classify";
import { redactValue, safeErrorInfo } from "./redact";
import type { LogLevel } from "./types";

export interface ErrorLogContext {
  requestId?: string;
  referenceId?: string;
  /** Route template or path, e.g. "POST /api/v1/auth/register". */
  route?: string;
  method?: string;
  path?: string;
  userId?: string | null;
  jobId?: string | null;
  durationMs?: number;
  /** Extra server-only context (already free of secrets; redacted again here). */
  extra?: Record<string, unknown>;
  /** Overrides the level derived from the error. */
  level?: LogLevel;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function minLevel(): LogLevel {
  const configured = process.env.LOG_LEVEL as LogLevel | undefined;
  if (configured && configured in LEVEL_ORDER) return configured;
  return process.env.NODE_ENV === "production" ? "info" : "debug";
}

function includeStacks(): boolean {
  return process.env.LOG_STACK_TRACES !== "false";
}

export function deploymentInfo(): Record<string, unknown> {
  return {
    environment: process.env.NODE_ENV ?? "development",
    vercelEnv: process.env.VERCEL_ENV ?? null,
    vercelRegion: process.env.VERCEL_REGION ?? null,
    vercelUrl: process.env.VERCEL_URL ?? null,
    gitCommit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    appVersion: process.env.npm_package_version ?? null,
  };
}

/** Build the log record for an error (exported for tests). */
export function buildErrorLogRecord(err: unknown, ctx: ErrorLogContext = {}): Record<string, unknown> {
  const appErr: AppError = isAppError(err) ? err : toAppError(err);
  const meta = appErr.meta ?? {};
  const referenceId = ctx.referenceId ?? appErr.referenceId;

  const record: Record<string, unknown> = {
    code: appErr.code,
    message: appErr.message,
    category: appErr.category,
    status: ctx.extra?.status ?? appErr.status,
    referenceId,
    requestId: ctx.requestId ?? null,
    errorTimestamp: appErr.timestamp,
    route: ctx.route ?? (meta.route as string | undefined) ?? null,
    method: ctx.method ?? (meta.method as string | undefined) ?? null,
    path: ctx.path ?? null,
    operation: meta.operation ?? null,
    userId: ctx.userId ?? (meta.userId as string | undefined) ?? null,
    jobId: ctx.jobId ?? (meta.jobId as string | undefined) ?? null,
    dbOperation: meta.dbOperation ?? null,
    table: meta.table ?? null,
    sqlState: meta.sqlState ?? null,
    aiProvider: meta.aiProvider ?? null,
    aiModel: meta.aiModel ?? null,
    aiTask: meta.aiTask ?? null,
    providerStatus: meta.providerStatus ?? null,
    durationMs: ctx.durationMs ?? null,
    retryable: appErr.retryable,
    deployment: deploymentInfo(),
    // Original exception: name, message, driver fields and (protected logs only) the stack.
    exception: safeErrorInfo(appErr.cause ?? appErr, { includeStack: includeStacks() }),
    meta: redactValue(meta),
  };
  if (ctx.extra) record.context = redactValue(ctx.extra);
  return record;
}

/** Write a classified error to the server log. */
export function logError(err: unknown, ctx: ErrorLogContext = {}): void {
  const appErr: AppError = isAppError(err) ? err : toAppError(err);
  const level = ctx.level ?? appErr.logLevel;
  if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel()]) return;

  const line = JSON.stringify({
    level,
    msg: "error",
    time: new Date().toISOString(),
    error: buildErrorLogRecord(appErr, ctx),
  });
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}
