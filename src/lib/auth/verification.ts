/**
 * Email verification and password-reset tokens.
 *
 * Tokens are single-use and time-limited; only their keyed hash is stored. Every
 * failure mode (missing, already used, expired) is reported precisely so the user
 * knows whether to request a new link or to open the most recent one.
 */
import { and, eq, isNull, gt } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { verificationTokens, users } from "@/lib/db/schema";
import { generateToken, hashToken } from "./tokens";
import { sendEmail, verificationEmailTemplate, passwordResetEmailTemplate, type EmailSendResult } from "./email";
import { appError } from "@/lib/errors";
import { requireEnv } from "@/lib/env";

export type TokenKind = "EMAIL_VERIFICATION" | "PASSWORD_RESET";

export async function issueToken(email: string, kind: TokenKind, userId?: string, ttlHours = 24): Promise<string> {
  const db = await getDb();
  // invalidate any previous unused tokens of this kind for this email
  await db.update(verificationTokens).set({ usedAt: new Date() }).where(and(eq(verificationTokens.email, email), eq(verificationTokens.kind, kind), isNull(verificationTokens.usedAt)));
  const token = generateToken(48);
  const tokenHash = hashToken(token);
  await db.insert(verificationTokens).values({
    id: crypto.randomUUID(),
    userId: userId ?? null,
    email,
    kind,
    tokenHash,
    expiresAt: new Date(Date.now() + ttlHours * 3600 * 1000),
  });
  return token;
}

export type TokenFailureReason = "ok" | "not_found" | "already_used" | "expired";

export interface ConsumedToken {
  email: string;
  userId: string | null;
}

/** Look up a token and explain why it cannot be used, without consuming it. */
export async function inspectToken(token: string, kind: TokenKind): Promise<{ reason: TokenFailureReason; row: any | null }> {
  if (!token) return { reason: "not_found", row: null };
  const db = await getDb();
  const tokenHash = hashToken(token);
  const rows = await db.select().from(verificationTokens).where(and(eq(verificationTokens.tokenHash, tokenHash), eq(verificationTokens.kind, kind))).limit(1);
  const row = rows[0];
  if (!row) return { reason: "not_found", row: null };
  if (row.usedAt) return { reason: "already_used", row };
  if (new Date(row.expiresAt).getTime() <= Date.now()) return { reason: "expired", row };
  return { reason: "ok", row };
}

export async function consumeToken(token: string, kind: TokenKind): Promise<ConsumedToken | null> {
  if (!token) return null;
  const db = await getDb();
  const tokenHash = hashToken(token);
  const rows = await db
    .select()
    .from(verificationTokens)
    .where(and(eq(verificationTokens.tokenHash, tokenHash), eq(verificationTokens.kind, kind), isNull(verificationTokens.usedAt), gt(verificationTokens.expiresAt, new Date())))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  await db.update(verificationTokens).set({ usedAt: new Date() }).where(eq(verificationTokens.id, row.id));
  return { email: row.email, userId: row.userId };
}

/**
 * Throw the precise error for a token that cannot be used. `subject` is the name of
 * the link, e.g. "password reset link".
 */
export function tokenError(reason: TokenFailureReason, subject: string): never {
  if (reason === "expired") {
    throw appError("AUTH_TOKEN_EXPIRED", { message: `This ${subject} has expired.`, action: "Request a new link and use it before it expires." });
  }
  if (reason === "already_used") {
    throw appError("AUTH_TOKEN_INVALID", { message: `This ${subject} has already been used.`, action: "Request a new link if you still need one." });
  }
  throw appError("AUTH_TOKEN_INVALID", { message: `This ${subject} is not valid.`, action: "Check that you opened the full link from the email, or request a new one." });
}

/** Base URL for links in emails. Production requires NEXT_PUBLIC_APP_URL so links never point at localhost. */
export function appBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return configured.replace(/\/$/, "");
  if (process.env.NODE_ENV === "production") {
    requireEnv(["NEXT_PUBLIC_APP_URL"], { feature: "sending verification and password-reset emails" });
  }
  return (process.env.AUTH_URL ?? "http://localhost:3000").replace(/\/$/, "");
}

export async function sendVerificationEmail(email: string, name: string, purpose: "verify" | "reset"): Promise<EmailSendResult> {
  const token = await issueToken(email, purpose === "verify" ? "EMAIL_VERIFICATION" : "PASSWORD_RESET", undefined, purpose === "verify" ? 24 : 1);
  const appUrl = appBaseUrl();
  const url = purpose === "verify"
    ? `${appUrl}/verify-email?token=${encodeURIComponent(token)}`
    : `${appUrl}/reset-password?token=${encodeURIComponent(token)}`;
  const tpl = purpose === "verify" ? verificationEmailTemplate(name, url) : passwordResetEmailTemplate(name, url);
  return sendEmail({ to: email, subject: tpl.subject, text: tpl.text, html: tpl.html });
}

export async function sendVerificationEmailForUser(userId: string): Promise<EmailSendResult & { userFound: boolean }> {
  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = rows[0];
  if (!user) return { userFound: false, delivered: false, provider: "local-log" };
  const result = await sendVerificationEmail(user.email, user.name, "verify");
  return { ...result, userFound: true };
}

export async function sendPasswordResetEmail(email: string, name: string): Promise<EmailSendResult> {
  return sendVerificationEmail(email, name, "reset");
}

/** Attach token issued for a user (used for password-reset with a known userId). */
export async function issueResetTokenForUser(email: string, userId: string): Promise<string> {
  return issueToken(email, "PASSWORD_RESET", userId, 1);
}
