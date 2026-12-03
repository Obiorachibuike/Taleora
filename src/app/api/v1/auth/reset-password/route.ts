import { withAuth, parseBody, apiOk, appError } from "@/lib/api/handler";
import { resetPasswordSchema } from "@/lib/validation/schemas";
import { consumeToken, inspectToken, tokenError } from "@/lib/auth/verification";
import { getDb } from "@/lib/db";
import { users, sessions } from "@/lib/db/schema";
import { eq, and, isNull } from "drizzle-orm";
import { hashPassword, validatePasswordStrength } from "@/lib/auth/password";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, resetPasswordSchema);
  if (!body.token.trim()) {
    throw appError("AUTH_TOKEN_MISSING", {
      message: "The password reset link is missing its security token.",
      action: "Open the full link from the email, or request a new one.",
    });
  }

  const strength = validatePasswordStrength(body.newPassword);
  if (!strength.ok) {
    throw appError("AUTH_PASSWORD_WEAK", {
      message: strength.issues.join(" "),
      details: { fields: [{ field: "newPassword", message: strength.message ?? strength.issues[0] ?? "Password is too weak." }] },
      meta: { operation: "password reset" },
    });
  }

  // Explain precisely why a link cannot be used (expired / already used / invalid).
  const inspected = await inspectToken(body.token, "PASSWORD_RESET");
  if (inspected.reason !== "ok") tokenError(inspected.reason, "password reset link");

  const consumed = await consumeToken(body.token, "PASSWORD_RESET");
  if (!consumed) tokenError("not_found", "password reset link");

  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.email, consumed.email)).limit(1);
  const user = rows[0];
  if (!user || user.deletedAt) tokenError("not_found", "password reset link");

  const passwordHash = await hashPassword(body.newPassword);
  await db.update(users).set({ passwordHash, updatedAt: new Date() }).where(eq(users.id, user.id));
  // A password reset invalidates every existing session for the account.
  await db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, user.id), isNull(sessions.revokedAt)));

  return apiOk({ reset: true }, ctx.requestId);
}, { allowAnonymous: true, operation: "password reset" });
