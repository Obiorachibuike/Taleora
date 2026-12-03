/**
 * Reference IDs.
 *
 * A reference ID is the identifier that connects a user-facing error message to its
 * server-side diagnostic record. It is always a UUID v4 so it can be quoted verbatim
 * in support requests and searched in logs.
 */
import crypto from "node:crypto";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,64}$/;

export function newReferenceId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    // Extremely defensive: older runtimes without randomUUID.
    const b = crypto.randomBytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = b.toString("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * Accept an inbound request ID (from a load balancer, Vercel, or the client) only when
 * it is short and made of safe characters — never echo arbitrary header content back.
 */
export function normalizeRequestId(header: string | null | undefined): string {
  if (header && SAFE_REQUEST_ID_RE.test(header.trim())) return header.trim();
  return newReferenceId();
}
