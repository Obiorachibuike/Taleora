import { z } from "zod";
import { withAuth, parseBody, apiOk, appError } from "@/lib/api/handler";
import { consumeToken, inspectToken, tokenError } from "@/lib/auth/verification";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { eq, isNull, and } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ token: z.string().min(1, "The verification token is required.") });

async function verify(token: string, requestId: string) {
  if (!token.trim()) {
    throw appError("AUTH_TOKEN_MISSING", {
      message: "The verification link is missing its security token.",
      action: "Open the full link from the email, or request a new one.",
    });
  }
  const inspected = await inspectToken(token, "EMAIL_VERIFICATION");
  if (inspected.reason !== "ok") tokenError(inspected.reason, "verification link");

  const consumed = await consumeToken(token, "EMAIL_VERIFICATION");
  if (!consumed) tokenError("not_found", "verification link");

  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.email, consumed.email)).limit(1);
  const user = rows[0];
  if (!user || user.deletedAt) tokenError("not_found", "verification link");

  if (user.emailVerifiedAt) {
    return apiOk({ verified: true, alreadyVerified: true }, requestId);
  }
  await db.update(users).set({ emailVerifiedAt: new Date() }).where(and(eq(users.id, user.id), isNull(users.emailVerifiedAt)));
  return apiOk({ verified: true, alreadyVerified: false }, requestId);
}

/** POST /api/v1/auth/verify-email — token in the JSON body. */
export const POST = withAuth(async (req, ctx) => {
  const { token } = await parseBody(req, schema);
  return verify(token, ctx.requestId);
}, { allowAnonymous: true, operation: "email verification" });

/** GET /api/v1/auth/verify-email?token=… — token in the query string (used by the link in the email). */
export const GET = withAuth(async (req, ctx) => {
  const token = new URL(req.url).searchParams.get("token") ?? "";
  return verify(token, ctx.requestId);
}, { allowAnonymous: true, operation: "email verification" });
