/**
 * Database-backed sessions.
 *
 * The browser holds an opaque random token in an httpOnly cookie; the database stores
 * only its keyed hash. `resolveSession` explains *why* a session is unusable so the
 * request boundary can tell the user "your session expired" instead of a bare 401.
 */
import { eq, and, isNull } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { users, sessions } from "@/lib/db/schema";
import type { User } from "@/lib/db/schema";
import { generateToken, hashToken } from "./tokens";
import { appError, classifyDatabaseError } from "@/lib/errors";

export const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME ?? "taleora_session";
const SESSION_TTL_DAYS = 30;

export function sessionCookieMaxAgeSeconds() {
  return SESSION_TTL_DAYS * 24 * 60 * 60;
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: sessionCookieMaxAgeSeconds(),
  };
}

export async function createSession(
  userId: string,
  meta?: { userAgent?: string | null; ipAddress?: string | null }
): Promise<{ token: string; expiresAt: Date }> {
  const token = generateToken(48);
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
  try {
    const db = await getDb();
    await db.insert(sessions).values({
      id: crypto.randomUUID(),
      userId,
      tokenHash,
      expiresAt,
      userAgent: meta?.userAgent?.slice(0, 300) ?? null,
      ipAddress: meta?.ipAddress ?? null,
      lastUsedAt: new Date(),
    });
  } catch (err) {
    // The credentials were valid, but the session row could not be written.
    const dbCause = classifyDatabaseError(err, { operation: "creating the session", table: "sessions", dbOperation: "sessions.insert" });
    throw appError("AUTH_SESSION_CREATE_FAILED", {
      cause: err,
      meta: { userId, dbErrorCode: dbCause.code, dbErrorMessage: dbCause.message, sqlState: dbCause.meta.sqlState ?? null },
    });
  }
  return { token, expiresAt };
}

export type SessionFailureReason = "ok" | "not_found" | "revoked" | "expired" | "user_missing" | "user_suspended" | "user_deleted";

export interface ResolvedSession {
  session: any | null;
  user: User | null;
  reason: SessionFailureReason;
}

/** Look up a session token and explain why it is (not) usable. */
export async function resolveSession(token: string | null | undefined): Promise<ResolvedSession> {
  if (!token) return { session: null, user: null, reason: "not_found" };
  const db = await getDb();
  const tokenHash = hashToken(token);
  const rows = await db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).limit(1);
  const session = rows[0];
  if (!session) return { session: null, user: null, reason: "not_found" };
  if (session.revokedAt) return { session: null, user: null, reason: "revoked" };
  if (new Date(session.expiresAt).getTime() <= Date.now()) return { session: null, user: null, reason: "expired" };

  const userRows = await db.select().from(users).where(eq(users.id, session.userId)).limit(1);
  const user = userRows[0];
  if (!user) return { session: null, user: null, reason: "user_missing" };
  if (user.deletedAt || user.status === "DELETED") return { session: null, user: null, reason: "user_deleted" };
  if (user.status !== "ACTIVE") return { session: null, user: null, reason: "user_suspended" };

  // touch lastUsedAt (best-effort, keep async)
  db.update(sessions).set({ lastUsedAt: new Date() }).where(eq(sessions.id, session.id)).catch(() => {});
  return { session, user, reason: "ok" };
}

export async function getSessionWithUser(token: string | null | undefined): Promise<{ session: any; user: User } | null> {
  const resolved = await resolveSession(token);
  return resolved.session && resolved.user ? { session: resolved.session, user: resolved.user } : null;
}

export async function revokeSession(token: string | null | undefined) {
  if (!token) return;
  const db = await getDb();
  await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.tokenHash, hashToken(token)));
}

export async function revokeAllSessions(userId: string) {
  const db = await getDb();
  await db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
}

export async function listSessions(userId: string) {
  const db = await getDb();
  return db
    .select({
      id: sessions.id,
      createdAt: sessions.createdAt,
      lastUsedAt: sessions.lastUsedAt,
      userAgent: sessions.userAgent,
      ipAddress: sessions.ipAddress,
      revokedAt: sessions.revokedAt,
    })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
    .orderBy(sessions.createdAt);
}

/** Revoke one session by id. Returns the number of rows affected. */
export async function revokeSessionById(userId: string, sessionId: string): Promise<number> {
  const db = await getDb();
  const rows = await db
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  return rows.length;
}

export function sessionTokenFromRequest(req: Request): string | null {
  const cookie = req.headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === SESSION_COOKIE_NAME) return rest.join("=");
  }
  return null;
}
