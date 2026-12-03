/**
 * API route boundary.
 *
 * `withAuth` wraps every route handler and guarantees that:
 *   - CSRF and session checks run before the handler;
 *   - every thrown value is classified into an AppError (see `@/lib/errors/classify`);
 *   - database errors are enriched with the live schema state (missing table vs.
 *     pending migration);
 *   - the response uses the standardized envelope and carries a reference ID;
 *   - a structured, redacted diagnostic record is written to the server log with the
 *     same reference ID.
 *
 * A route handler never needs to catch errors itself. It throws `appError(...)` (or any
 * other error — it will be classified) and the boundary produces the response.
 */
import { NextResponse } from "next/server";
import { z, type ZodSchema } from "zod";
import { getSessionWithUser, resolveSession, sessionTokenFromRequest, sessionCookieOptions, SESSION_COOKIE_NAME } from "@/lib/auth/session";
import {
  AppError,
  appError,
  errorResponse,
  isKnownErrorCode,
  LEGACY_CODE_MAP,
  logError,
  normalizeErrorCode,
  normalizeRequestId,
  successResponse,
  toAppError,
  zodToAppError,
  type ErrorEnvelope,
  type SuccessEnvelope,
} from "@/lib/errors";
import { enrichDatabaseError } from "@/lib/db/diagnostics";
import type { User } from "@/lib/db/schema";
import type { ApiResponse } from "@/shared/types";

/**
 * Legacy HTTP error (kept so existing routes keep compiling).
 *
 * Prefer `appError("CODE", { message, details })` in new code. Legacy codes are
 * normalized to catalog codes, which fixes the HTTP status and category.
 */
export class HttpError extends AppError {
  constructor(status: number, code: string, message: string, details?: unknown) {
    const mapped = normalizeErrorCode(code);
    const known = isKnownErrorCode(code) || (typeof code === "string" && code.toLowerCase() in LEGACY_CODE_MAP);
    super({
      code: mapped,
      // Unknown legacy codes keep the status the caller chose.
      ...(known ? {} : { status }),
      message,
      details: (details ?? undefined) as Record<string, unknown> | undefined,
      meta: { legacyErrorCode: code, legacyStatus: status },
    });
    this.name = "HttpError";
  }
}

/** Standard success response. */
export function apiOk<T>(data: T, requestId: string): NextResponse<SuccessEnvelope<T>> {
  return successResponse(data, requestId);
}

/** Standard error response built from an explicit status / code / message. */
export function apiError(status: number, code: string, message: string, requestId: string, details?: unknown): NextResponse<ErrorEnvelope> {
  const err = new AppError({ code, status, message, details: (details ?? undefined) as Record<string, unknown> | undefined });
  return errorResponse(err.withReferenceId(requestId), { requestId });
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function pathOf(req: Request): string {
  try {
    return new URL(req.url).pathname;
  } catch {
    return "unknown";
  }
}

/**
 * Classify, enrich, log and serialize an error raised while handling a request.
 * Exported so routes that do not use `withAuth` (webhooks, health) can share it.
 */
export async function handleRouteError(
  err: unknown,
  ctx: { requestId: string; route?: string; method?: string; path?: string; userId?: string | null; jobId?: string | null; operation?: string; startedAt?: number }
): Promise<NextResponse<ErrorEnvelope>> {
  let appErr = toAppError(err, { route: ctx.route, method: ctx.method, userId: ctx.userId, jobId: ctx.jobId, operation: ctx.operation });

  // A missing table / column is usually a pending migration: find the real cause.
  if (appErr.category === "database") {
    try {
      appErr = await enrichDatabaseError(appErr);
    } catch {
      /* diagnosis is best-effort */
    }
  }

  // One ID for the whole request: response body, headers and log record.
  appErr = appErr.withReferenceId(ctx.requestId);

  logError(appErr, {
    requestId: ctx.requestId,
    referenceId: ctx.requestId,
    route: ctx.route,
    method: ctx.method,
    path: ctx.path,
    userId: ctx.userId,
    jobId: ctx.jobId,
    durationMs: ctx.startedAt ? Date.now() - ctx.startedAt : undefined,
  });

  return errorResponse(appErr, { requestId: ctx.requestId, referenceId: ctx.requestId });
}

/** Wrap a route handler with auth, CSRF check and centralized error handling. */
export function withAuth(
  handler: (req: Request, ctx: AuthCtx) => Promise<Response>,
  opts?: { allowAnonymous?: boolean; /** Short description used in error messages, e.g. "user registration". */ operation?: string }
) {
  return async (req: Request, nextContext?: any): Promise<Response> => {
    const rawParams = nextContext?.params ?? nextContext ?? {};
    const params = rawParams?.params ?? rawParams;
    const reqId = normalizeRequestId(req.headers.get("x-request-id"));
    const startedAt = Date.now();
    const path = pathOf(req);
    const route = `${req.method} ${path}`;
    let userId: string | null = null;

    try {
      // CSRF: mutating requests must carry a trusted Origin/Referer.
      // "Trusted" = same host as the request (default) or an explicitly configured origin allowlist.
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
        const origin = req.headers.get("origin");
        const referer = req.headers.get("referer");
        const host = (req.headers.get("host") ?? new URL(req.url).host) || "";
        const originHost = hostOf(origin);
        const refHost = hostOf(referer);
        const serverHost = hostOf(`http://${host}`);
        const configured = process.env.NEXT_PUBLIC_APP_URL ?? process.env.AUTH_URL;
        const configuredHost = hostOf(configured ?? null);
        const allowedHosts = new Set([serverHost, configuredHost ?? undefined].filter(Boolean) as string[]);
        if (originHost || refHost) {
          const ok = allowedHosts.has(originHost ?? "") || allowedHosts.has(refHost ?? "");
          if (!ok) {
            throw appError("CSRF_ORIGIN_UNTRUSTED", {
              meta: { originHost: originHost ?? null, refererHost: refHost ?? null, allowedHosts: [...allowedHosts] },
            });
          }
        }
        // No Origin/Referer: safe-methods or non-browser clients are allowed
        // (e.g. server-to-server, curl). Session cookie auth still applies.
      }

      const token = sessionTokenFromRequest(req);
      if (!token && !opts?.allowAnonymous) {
        throw appError("UNAUTHENTICATED", { meta: { reason: "no_session_cookie" } });
      }
      if (token) {
        const resolved = await resolveSession(token);
        if (resolved.session && resolved.user) {
          userId = resolved.user.id;
        } else if (!opts?.allowAnonymous) {
          // Tell the user why the session is not usable instead of a bare "unauthenticated".
          if (resolved.reason === "expired") throw appError("SESSION_EXPIRED");
          if (resolved.reason === "user_suspended") throw appError("AUTH_ACCOUNT_SUSPENDED", { meta: { reason: resolved.reason } });
          if (resolved.reason === "user_deleted") throw appError("AUTH_ACCOUNT_DELETED", { meta: { reason: resolved.reason } });
          throw appError("SESSION_INVALID", { meta: { reason: resolved.reason } });
        }
      }

      const session = userId && token ? await getSessionWithUser(token) : null;
      const user = session?.user ?? null;
      const ctx: AuthCtx = { user, sessionToken: token, params, requestId: reqId };
      return await handler(req, ctx);
    } catch (err) {
      return handleRouteError(err, { requestId: reqId, route, method: req.method, path, userId, operation: opts?.operation ?? route, startedAt });
    }
  };
}

export interface AuthCtx {
  user: User | null;
  sessionToken: string | null;
  params: any;
  requestId: string;
}

/** Parse and validate a JSON body with zod. Throws a classified AppError on failure. */
export async function parseBody<S extends z.ZodTypeAny>(req: Request, schema: S): Promise<z.output<S>> {
  const contentType = req.headers.get("content-type");
  if (contentType && !/^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType.trim())) {
    throw appError("UNSUPPORTED_MEDIA_TYPE", {
      message: `This endpoint expects a JSON request body, but the request was sent as "${contentType.split(";")[0].trim()}".`,
      action: 'Send the request with the header "Content-Type: application/json".',
      meta: { receivedContentType: contentType.split(";")[0].trim() },
    });
  }
  let raw: unknown;
  try {
    raw = await req.json();
  } catch (err) {
    throw appError("INVALID_JSON", {
      message: "The request body could not be read as JSON. It is empty, truncated, or malformed.",
      action: 'Send a valid JSON body with the header "Content-Type: application/json".',
      meta: { internalMessage: err instanceof Error ? err.message : String(err) },
      cause: err,
    });
  }
  if (raw === null || raw === undefined) {
    throw appError("REQUEST_BODY_MISSING");
  }
  return parseBodySync(raw, schema);
}

export function parseBodySync<S extends z.ZodTypeAny>(raw: unknown, schema: S): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw zodToAppError(result.error);
  }
  return result.data as z.output<S>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Validate a UUID taken from the URL path. Without this, a malformed id reaches
 * PostgreSQL and surfaces as an opaque "invalid input syntax for type uuid" error.
 */
export function uuidParam(value: unknown, name: string): string {
  if (typeof value === "string" && UUID_RE.test(value)) return value;
  throw appError("INVALID_PATH_PARAMETER", {
    message: `The ${name} in the URL is not a valid identifier, so the request could not be processed.`,
    action: "Check the link, or open the item from its list.",
    details: { fields: [{ field: name, message: `${name} must be a UUID.` }] },
    meta: { param: name, receivedType: typeof value },
  });
}

/** Read a bounded integer from the query string, with a precise error for invalid values. */
export function queryInt(url: URL, name: string, fallback: number, opts: { min?: number; max?: number } = {}): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || (opts.min !== undefined && value < opts.min) || (opts.max !== undefined && value > opts.max)) {
    const range = [opts.min, opts.max].filter((v) => v !== undefined).join(" to ");
    throw appError("INVALID_QUERY_PARAMETER", {
      message: `The "${name}" query parameter must be an integer${range ? ` between ${range}` : ""}, but "${raw.slice(0, 40)}" was received.`,
      action: `Correct the "${name}" parameter and try again.`,
      details: { fields: [{ field: name, message: `${name} must be an integer${range ? ` between ${range}` : ""}.` }] },
      meta: { param: name },
    });
  }
  return value;
}

export function requireAdmin(user: User | null, roles?: ("ADMIN" | "SUPER_ADMIN")[]) {
  if (!user) throw appError("UNAUTHENTICATED");
  const allowed = roles ?? ["ADMIN", "SUPER_ADMIN"];
  if (!(allowed as string[]).includes(user.role)) {
    throw appError("ADMIN_REQUIRED", { meta: { userRole: user.role, requiredRoles: allowed } });
  }
}

export function requireSuperAdmin(user: User | null) {
  if (!user) throw appError("UNAUTHENTICATED");
  if (user.role !== "SUPER_ADMIN") {
    throw appError("SUPER_ADMIN_REQUIRED", { meta: { userRole: user.role } });
  }
}

export function requireOwnership(user: User | null, ownerId: string | null | undefined) {
  if (!user) throw appError("UNAUTHENTICATED");
  if (user.role === "ADMIN" || user.role === "SUPER_ADMIN") return;
  if (!ownerId || ownerId !== user.id) {
    throw appError("RESOURCE_OWNERSHIP_REQUIRED", { meta: { userId: user.id, ownerId: ownerId ?? null } });
  }
}

export function setSessionCookie(res: NextResponse, token: string | null) {
  if (token) {
    res.cookies.set(SESSION_COOKIE_NAME, token, sessionCookieOptions());
  }
}

export function jsonWithSession<T>(data: T, requestId: string, token: string | null): NextResponse<SuccessEnvelope<T>> {
  const res = apiOk(data, requestId);
  if (token) setSessionCookie(res, token);
  return res;
}

export function clearSessionCookie(res: NextResponse) {
  res.cookies.set(SESSION_COOKIE_NAME, "", { ...sessionCookieOptions(), maxAge: 0 });
}

/** Re-exported for convenience so routes can import everything from the handler. */
export { AppError, appError };
export type { ApiResponse };
