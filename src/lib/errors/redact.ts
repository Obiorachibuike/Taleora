/**
 * Redaction helpers.
 *
 * Everything that leaves the process through logs must pass through here. The goal is
 * that a log line can be read by an operator without ever exposing a password, API key,
 * token, session cookie, database credential, or the user's manuscript text.
 */

const SENSITIVE_KEYS = new Set([
  "password", "newpassword", "currentpassword", "passwordhash", "password_hash", "hash",
  "token", "tokenhash", "token_hash", "sessiontoken", "session_token", "session", "cookie", "set-cookie",
  "apikey", "api_key", "apikeyencrypted", "api_key_encrypted", "authorization", "auth",
  "secret", "clientsecret", "client_secret", "privatekey", "private_key", "signature",
  "emailverificationtoken", "resettoken", "resettokenhash", "access_token", "refresh_token", "id_token",
  "database_url", "databaseurl", "connectionstring", "connection_string", "dsn",
  "creditcard", "card_number", "cvv",
]);

/** Keys whose values are manuscript content or prompts — never log them. */
const CONTENT_KEYS = new Set([
  "text", "content", "originaltext", "original_text", "resulttext", "result_text",
  "prompt", "system", "messages", "manuscript", "chapter", "chapters", "body",
  "beforetext", "before_text", "aftertext", "after_text", "html", "raw", "rawjson", "raw_json",
]);

const STRING_PATTERNS: Array<[RegExp, string]> = [
  // Connection strings with credentials: keep the scheme and host, drop user:password.
  [/\b(postgres(?:ql)?:\/\/)([^/\s:@]+)(?::([^/\s@]*))?@/gi, "$1***:***@"],
  [/\b(mongodb(?:\+srv)?|redis|mysql|amqp):\/\/([^/\s:@]+)(?::([^/\s@]*))?@/gi, "$1://***:***@"],
  // Bearer / Basic authorization values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  // Common API key shapes.
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[redacted-api-key]"],
  [/\bkey-[A-Za-z0-9_-]{12,}\b/g, "[redacted-api-key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "[redacted-token]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted-token]"],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]"],
  // key=value / "key": "value" pairs for sensitive names inside free text.
  [/((?:password|passwd|pwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*)(["']?)[^\s"',;&]{4,}\2/gi, "$1[redacted]"],
  // Session cookies.
  [/((?:taleora_session|SESSION_COOKIE_NAME)=)[^;\s]+/gi, "$1[redacted]"],
  // Email addresses → keep the domain only.
  [/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "$1***$2"],
];

/** Scrub secrets and PII out of a free-text string. */
export function redactString(input: string): string {
  let out = input;
  for (const [pattern, replacement] of STRING_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase();
  if (SENSITIVE_KEYS.has(k)) return true;
  return k.includes("password") || k.includes("secret") || k.includes("token") || k.includes("apikey") || k.includes("api_key") || k.includes("cookie") || k.includes("authorization");
}

function isContentKey(key: string): boolean {
  return CONTENT_KEYS.has(key.toLowerCase());
}

const MAX_STRING = 2000;
const MAX_ARRAY = 50;
const MAX_KEYS = 60;

/** Deep-redact an arbitrary value so it is safe to write to logs. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const s = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…[truncated ${value.length} chars]` : value;
    return redactString(s);
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return value;
  if (typeof value === "function") return "[function]";
  if (typeof value === "symbol") return value.toString();
  if (depth > 6) return "[max-depth]";
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return safeErrorInfo(value, { includeStack: false });
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map((v) => redactValue(v, depth + 1));
    if (value.length > MAX_ARRAY) items.push(`…[${value.length - MAX_ARRAY} more]`);
    return items;
  }
  if (value instanceof Map) return redactValue(Object.fromEntries(value), depth + 1);
  if (value instanceof Set) return redactValue([...value], depth + 1);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [k, v] of entries.slice(0, MAX_KEYS)) {
      if (isSensitiveKey(k)) out[k] = "[redacted]";
      else if (isContentKey(k)) out[k] = typeof v === "string" ? `[content ${v.length} chars]` : "[content]";
      else out[k] = redactValue(v, depth + 1);
    }
    if (entries.length > MAX_KEYS) out["…"] = `[${entries.length - MAX_KEYS} more keys]`;
    return out;
  }
  return String(value);
}

export interface SafeErrorInfo {
  name: string;
  message: string;
  code?: string;
  status?: number;
  stack?: string;
  cause?: SafeErrorInfo;
  [key: string]: unknown;
}

/**
 * Convert an Error (and its cause chain) into a log-safe structure.
 * Stack traces are only included when explicitly requested — they belong in protected
 * server logs, never in an HTTP response.
 */
export function safeErrorInfo(err: unknown, opts: { includeStack?: boolean; maxDepth?: number } = {}): SafeErrorInfo {
  const includeStack = opts.includeStack ?? false;
  const maxDepth = opts.maxDepth ?? 5;
  const seen = new WeakSet<object>();

  const walk = (e: unknown, depth: number): SafeErrorInfo => {
    if (e === null || e === undefined) return { name: "Unknown", message: String(e) };
    if (typeof e !== "object") return { name: typeof e, message: redactString(String(e)) };
    const obj = e as Record<string, unknown>;
    if (seen.has(obj)) return { name: "Circular", message: "[circular]" };
    seen.add(obj);

    const info: SafeErrorInfo = {
      name: typeof obj.name === "string" ? obj.name : "Error",
      message: redactString(typeof obj.message === "string" ? obj.message : String(obj)),
    };
    if (typeof obj.code === "string" || typeof obj.code === "number") info.code = String(obj.code);
    if (typeof obj.status === "number") info.status = obj.status;
    else if (typeof obj.statusCode === "number") info.status = obj.statusCode;

    // Database / driver specific fields that help diagnosis and are not secrets.
    for (const key of ["severity", "detail", "hint", "table", "column", "constraint", "schema", "routine", "syscall", "errno", "sqlState", "sqlstate"]) {
      const v = obj[key];
      if (typeof v === "string" || typeof v === "number") info[key] = typeof v === "string" ? redactString(v) : v;
    }

    if (includeStack && typeof obj.stack === "string") info.stack = redactString(obj.stack);
    if (depth < maxDepth && obj.cause !== undefined && obj.cause !== null) info.cause = walk(obj.cause, depth + 1);
    return info;
  };

  return walk(err, 0);
}

/**
 * Strip secrets from a message that is about to be shown to a client. Used as a last
 * line of defence for messages that come from third-party libraries.
 */
export function sanitizeClientMessage(message: string): string {
  const cleaned = redactString(message)
    // Never leak SQL text or bound parameters from Drizzle's wrapped errors.
    .replace(/Failed query:\s*[\s\S]*$/i, "the database query failed")
    .replace(/\bparams:\s*\[[\s\S]*$/i, "")
    .trim();
  return cleaned;
}
