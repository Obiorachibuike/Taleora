/**
 * Structured logging. Writes single-line JSON to stdout/stderr.
 * Secrets, credentials and manuscript content must NEVER be logged — every value
 * passes through the shared redaction layer in `@/lib/errors/redact`.
 */
import { redactValue } from "@/lib/errors/redact";
import { newReferenceId } from "@/lib/errors/ids";

export type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MIN_LEVEL: Level = (process.env.LOG_LEVEL as Level) ?? (process.env.NODE_ENV === "production" ? "info" : "debug");

/** Redact secrets and manuscript content from a value before logging it. */
export function redact(value: unknown, depth = 0): unknown {
  return redactValue(value, depth);
}

function write(level: Level, msg: string, meta?: Record<string, unknown>) {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[MIN_LEVEL]) return;
  const line = {
    level,
    msg,
    time: new Date().toISOString(),
    ...(meta ? { meta: redact(meta) } : {}),
  };
  const out = JSON.stringify(line);
  if (level === "error" || level === "warn") process.stderr.write(out + "\n");
  else process.stdout.write(out + "\n");
}

export const log = {
  debug: (msg: string, meta?: Record<string, unknown>) => write("debug", msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => write("info", msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => write("warn", msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => write("error", msg, meta),
};

/** Generate a request / reference ID (UUID v4). */
export function requestId(): string {
  return newReferenceId();
}

export { logError } from "@/lib/errors/log";
