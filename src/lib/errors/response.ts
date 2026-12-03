/**
 * Consistent API responses.
 *
 * Success:  { ok: true,  success: true,  data, requestId }
 * Failure:  { ok: false, success: false, error: { code, message, category, status,
 *            referenceId, requestId, timestamp, action?, retryable?, details? }, requestId }
 *
 * `ok` is kept for backwards compatibility with existing clients; `success` and the
 * richer `error` object are the canonical shape. Stack traces, SQL text, credentials
 * and other internal details are never included.
 */
import { NextResponse } from "next/server";
import { AppError, isAppError } from "./app-error";
import { toAppError } from "./classify";
import type { ClientError, ErrorEnvelope, SuccessEnvelope } from "./types";

export const REQUEST_ID_HEADER = "x-request-id";
export const REFERENCE_ID_HEADER = "x-reference-id";
export const ERROR_CODE_HEADER = "x-error-code";

export interface ErrorResponseOptions {
  requestId: string;
  /** Overrides the error's own reference ID (used to tie it to the request). */
  referenceId?: string;
  headers?: HeadersInit;
}

export function errorBody(err: AppError, requestId: string, referenceId?: string): ErrorEnvelope {
  const client: ClientError = err.toClient(requestId);
  if (referenceId) client.referenceId = referenceId;
  return { ok: false, success: false, error: client, requestId };
}

function commonHeaders(requestId: string, referenceId: string, code: string): Record<string, string> {
  return {
    [REQUEST_ID_HEADER]: requestId,
    [REFERENCE_ID_HEADER]: referenceId,
    [ERROR_CODE_HEADER]: code,
    "Cache-Control": "no-store",
  };
}

/** Build the standardized error response for any thrown value. */
export function errorResponse(err: unknown, opts: ErrorResponseOptions): NextResponse<ErrorEnvelope> {
  const appErr = isAppError(err) ? err : toAppError(err);
  const referenceId = opts.referenceId ?? appErr.referenceId;
  const body = errorBody(appErr, opts.requestId, referenceId);
  const headers = new Headers(opts.headers);
  for (const [k, v] of Object.entries(commonHeaders(opts.requestId, referenceId, appErr.code))) headers.set(k, v);

  const retryAfter = appErr.details?.retryAfterSeconds;
  if (appErr.status === 429 && typeof retryAfter === "number") headers.set("Retry-After", String(retryAfter));

  return NextResponse.json(body, { status: appErr.status, headers });
}

/** Build the standardized success response. */
export function successResponse<T>(data: T, requestId: string, init: { status?: number; headers?: HeadersInit } = {}): NextResponse<SuccessEnvelope<T>> {
  const headers = new Headers(init.headers);
  headers.set(REQUEST_ID_HEADER, requestId);
  headers.set("Cache-Control", "no-store");
  return NextResponse.json({ ok: true, success: true, data, requestId } as SuccessEnvelope<T>, { status: init.status ?? 200, headers });
}

/** Serialize an error as a Server-Sent Events `error` event (client-safe). */
export function sseErrorEvent(err: unknown, requestId: string): string {
  const appErr = isAppError(err) ? err : toAppError(err);
  const payload = appErr.toClient(requestId);
  return `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
}
