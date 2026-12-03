/**
 * Taleora centralized error handling.
 *
 *   import { AppError, appError, toAppError, errorResponse, logError } from "@/lib/errors";
 *
 * - `catalog.ts`   — every error code, with HTTP status, category, message and action
 * - `app-error.ts` — the AppError type
 * - `classify.ts`  — turns any thrown value into a classified AppError
 * - `classifiers/` — database (SQLSTATE) and AI provider classification
 * - `response.ts`  — the consistent API response envelope
 * - `log.ts`       — structured, redacted server-side diagnostics
 * - `redact.ts`    — secret / PII scrubbing
 */
export * from "./types";
export * from "./catalog";
export * from "./app-error";
export * from "./ids";
export * from "./redact";
export * from "./classify";
export * from "./classifiers/database";
export * from "./classifiers/ai";
export * from "./response";
export * from "./log";
