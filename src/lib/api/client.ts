"use client";
/**
 * Browser-side API client.
 *
 * Every Taleora API route answers with the standard envelope:
 *   success → { ok: true,  success: true,  data, requestId }
 *   failure → { ok: false, success: false, error: { code, message, category, status,
 *               referenceId, timestamp, action?, retryable?, details? }, requestId }
 *
 * This client turns the failure envelope into an `ApiError` that carries everything the
 * UI needs to explain the problem: what failed, what to do next, which fields are
 * invalid, whether retrying can help, and the reference ID to quote to support.
 */
import type { ApiResponse, ApiErrorBody } from "@/shared/types";

export interface FieldIssue {
  field: string;
  message: string;
  code?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly category: string;
  readonly referenceId: string;
  readonly requestId: string;
  readonly timestamp: string;
  readonly action?: string;
  readonly retryable: boolean;
  readonly details?: { fields?: FieldIssue[]; [key: string]: unknown };

  constructor(payload: Partial<ApiErrorBody> & { message: string }, requestId = "") {
    super(payload.message);
    this.name = "ApiError";
    this.status = payload.status ?? 0;
    this.code = payload.code ?? "UNKNOWN";
    this.category = payload.category ?? "internal";
    this.referenceId = payload.referenceId ?? requestId;
    this.requestId = requestId;
    this.timestamp = payload.timestamp ?? new Date().toISOString();
    this.action = payload.action;
    this.retryable = payload.retryable ?? false;
    this.details = payload.details;
  }

  /** Field name → message, for inline form errors. */
  get fieldErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const issue of this.details?.fields ?? []) out[issue.field] = issue.message;
    return out;
  }

  /** True when the user has to sign in again. */
  get isUnauthenticated(): boolean {
    return this.status === 401 || this.category === "authentication";
  }

  /** A short heading suitable for a toast title. */
  get title(): string {
    switch (this.category) {
      case "validation": return "Please check the form";
      case "authentication": return "Sign in required";
      case "authorization": return "Not allowed";
      case "not_found": return "Not found";
      case "conflict": return "Changed elsewhere";
      case "rate_limit": return "Too many requests";
      case "entitlement": return "Plan limit reached";
      case "ai_provider": return "AI generation failed";
      case "job": return "Generation problem";
      case "file":
      case "storage": return "File problem";
      case "email": return "Email problem";
      case "payment": return "Payment problem";
      case "database":
      case "configuration":
      case "internal":
      case "network": return "Something went wrong";
      default: return "Request failed";
    }
  }

  /** Message + next step, as one string. */
  get fullMessage(): string {
    return this.action ? `${this.message} ${this.action}` : this.message;
  }

  toString(): string {
    const ref = this.referenceId ? ` (Reference ID: ${this.referenceId})` : "";
    return `${this.fullMessage}${ref}`;
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError;
}

/** The user-facing message for any thrown value. */
export function errorMessage(err: unknown, fallback = "Something went wrong. Please try again."): string {
  if (isApiError(err)) return err.fullMessage;
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return fallback;
}

/** The reference ID to show for unexpected failures (empty for expected ones). */
export function errorReferenceId(err: unknown): string | null {
  if (!isApiError(err)) return null;
  // Expected, user-correctable problems do not need a support reference.
  if (err.status >= 400 && err.status < 500 && err.category !== "authentication") return null;
  return err.referenceId || null;
}

function newRequestId(): string | undefined {
  try {
    return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined;
  } catch {
    return undefined;
  }
}

export async function api<T = any>(path: string, options: RequestInit = {}): Promise<{ ok: boolean; data: T; requestId?: string }> {
  const headers = new Headers(options.headers);
  if (!headers.has("Content-Type") && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const requestId = newRequestId();
  if (requestId && !headers.has("X-Request-Id")) headers.set("X-Request-Id", requestId);

  let res: Response;
  try {
    res = await fetch(path, { ...options, headers, credentials: "same-origin" });
  } catch (err) {
    // The request never reached the server: offline, DNS failure, CORS, aborted.
    throw new ApiError({
      code: "NETWORK_ERROR",
      category: "network",
      status: 0,
      message: "Taleora could not be reached, so the request was not sent.",
      action: "Check your internet connection and try again.",
      retryable: true,
      details: { cause: err instanceof Error ? err.name : "unknown" },
    }, requestId ?? "");
  }

  let body: any = null;
  try {
    body = await res.json();
  } catch {
    // No JSON body (204, or a proxy error page). Handled below.
  }

  if (!res.ok || (body && body.ok === false)) {
    const error = body?.error;
    if (error && typeof error.message === "string") {
      throw new ApiError(error, body.requestId ?? res.headers.get("x-request-id") ?? "");
    }
    // A response that is not our envelope (proxy, gateway, HTML error page).
    throw new ApiError({
      code: res.status === 502 || res.status === 503 || res.status === 504 ? "SERVICE_UNAVAILABLE" : "UNKNOWN",
      category: res.status >= 500 ? "internal" : "validation",
      status: res.status,
      message: res.status >= 500
        ? "Taleora returned an unexpected response, so the request could not be completed."
        : `The request was rejected (HTTP ${res.status}).`,
      action: res.status >= 500 ? "Try again in a moment. If the problem persists, contact support." : "Refresh the page and try again.",
      retryable: res.status >= 500 || res.status === 429,
      referenceId: res.headers.get("x-reference-id") ?? res.headers.get("x-request-id") ?? undefined,
    }, res.headers.get("x-request-id") ?? "");
  }

  const envelope = body as ApiResponse<T> | null;
  return { ok: true, data: (envelope && "data" in envelope ? envelope.data : body) as T, requestId: envelope?.requestId ?? res.headers.get("x-request-id") ?? undefined };
}

export function setTokens(_t: unknown) { /* no-op — cookies */ }

export function clearTokens() { /* no-op — cookies */ }

export function isAuthed(): boolean {
  return true; // session determined server-side; pages handle 401 gracefully
}

/** Build a FormData body with JSON fields serialized as JSON string fields. */
export function formDataFrom(obj: Record<string, any>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "object") fd.append(k, JSON.stringify(v));
    else fd.append(k, String(v));
  }
  return fd;
}
