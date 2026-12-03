/**
 * Security tokens for sessions, email verification and password reset.
 *
 * Only the keyed hash of a token is stored. The key is AUTH_SECRET, so a leaked
 * database cannot be used to validate guessed tokens, and the secret is required for
 * every authenticated operation.
 */
import crypto from "node:crypto";
import { appError } from "@/lib/errors";
import { log } from "@/lib/logging";

const MIN_SECRET_LENGTH = 32;
const DEV_FALLBACK_SECRET = "taleora-development-only-secret-never-use-in-production";
let warnedAboutDevSecret = false;

/**
 * Return AUTH_SECRET, or throw a precise, actionable error when it is missing or
 * invalid. In local development and tests a fixed development-only secret is used so
 * that the dev server and the worker can validate each other's tokens.
 */
export function getAuthSecret(): string {
  const raw = process.env.AUTH_SECRET?.trim();
  if (raw) {
    if (/^replace-me/i.test(raw)) {
      throw appError("AUTH_SECRET_INVALID", {
        message: "Authentication is temporarily unavailable because the AUTH_SECRET environment variable is still set to the placeholder value from .env.example. Contact the administrator.",
        meta: { envInvalid: ["AUTH_SECRET"], reason: "placeholder" },
      });
    }
    if (raw.length < MIN_SECRET_LENGTH) {
      throw appError("AUTH_SECRET_INVALID", {
        message: `Authentication is temporarily unavailable because the AUTH_SECRET environment variable is too short (${raw.length} characters; at least ${MIN_SECRET_LENGTH} are required). Contact the administrator.`,
        meta: { envInvalid: ["AUTH_SECRET"], reason: "too_short", length: raw.length },
      });
    }
    return raw;
  }

  if (process.env.NODE_ENV === "production") {
    throw appError("AUTH_SECRET_MISSING", {
      meta: { envMissing: ["AUTH_SECRET"], environment: process.env.NODE_ENV, vercelEnv: process.env.VERCEL_ENV ?? null },
    });
  }

  if (!warnedAboutDevSecret) {
    warnedAboutDevSecret = true;
    log.warn("AUTH_SECRET is not set — using the development-only fallback secret", {
      impact: "Sessions and email links will not be secure. Set AUTH_SECRET before deploying.",
    });
  }
  return DEV_FALLBACK_SECRET;
}

/** Generate a cryptographically-random URL-safe token (not stored — we store its hash). */
export function generateToken(bytes = 48): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/** Keyed hash of a token. Deterministic, so lookups by token are possible. */
export function hashToken(token: string): string {
  return crypto.createHmac("sha256", getAuthSecret()).update(token).digest("hex");
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
