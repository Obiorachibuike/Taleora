/**
 * Shared types for Taleora's centralized error-handling system.
 *
 * Every error surfaced to a client carries: a unique error code, a human-readable
 * message, an HTTP status, a category, a reference ID that ties the user-facing
 * message to the server-side diagnostic record, and an ISO-8601 timestamp.
 */

export const ERROR_CATEGORIES = [
  "validation",
  "authentication",
  "authorization",
  "not_found",
  "conflict",
  "rate_limit",
  "entitlement",
  "database",
  "configuration",
  "ai_provider",
  "job",
  "file",
  "storage",
  "email",
  "payment",
  "network",
  "internal",
] as const;

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export type LogLevel = "debug" | "info" | "warn" | "error";

/** A single field-level validation problem (client-safe). */
export interface FieldIssue {
  field: string;
  message: string;
  code?: string;
}

/** Client-safe details attached to an error. Never contains secrets or stack traces. */
export interface ErrorDetails {
  fields?: FieldIssue[];
  [key: string]: unknown;
}

/** The error object returned to clients. */
export interface ClientError {
  code: string;
  message: string;
  category: ErrorCategory;
  status: number;
  referenceId: string;
  requestId?: string;
  timestamp: string;
  /** Suggested corrective action, when one exists. */
  action?: string;
  /** Whether retrying the same request may succeed without changes. */
  retryable?: boolean;
  details?: ErrorDetails;
}

export interface ErrorEnvelope {
  /** Legacy flag (kept for backwards compatibility with existing clients). */
  ok: false;
  success: false;
  error: ClientError;
  requestId: string;
}

export interface SuccessEnvelope<T> {
  ok: true;
  success: true;
  data: T;
  requestId: string;
}

export type ApiEnvelope<T> = SuccessEnvelope<T> | ErrorEnvelope;

export interface CatalogEntry {
  status: number;
  category: ErrorCategory;
  /** Default human-readable message. Must explain what failed and what to do next. */
  message: string;
  /** Default corrective action. */
  action?: string;
  retryable?: boolean;
  /** Expected, user-correctable problems are logged at warn; unexpected ones at error. */
  logLevel?: LogLevel;
}
