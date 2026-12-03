import { withAuth, parseBody, apiOk } from "@/lib/api/handler";
import { forgotPasswordSchema } from "@/lib/validation/schemas";
import { eq, isNull } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { sendPasswordResetEmail } from "@/lib/auth/verification";
import { appError } from "@/lib/errors";
import { requireEnv } from "@/lib/env";
import { log } from "@/lib/logging";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, forgotPasswordSchema);

  // Pre-flight: if email delivery cannot work at all, say so for every request. This
  // check is independent of whether the account exists, so it does not leak anything.
  if (process.env.NODE_ENV === "production") {
    requireEnv(["RESEND_API_KEY", "NEXT_PUBLIC_APP_URL"], { feature: "sending password-reset emails" });
  }

  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.email, body.email.toLowerCase())).limit(1);
  // Always respond the same way — do not reveal whether the email exists
  if (rows[0] && !rows[0].deletedAt) {
    try {
      const result = await sendPasswordResetEmail(rows[0].email, rows[0].name);
      if (!result.delivered && result.error) {
        // The response stays uniform to avoid account enumeration; the precise cause
        // is recorded server-side with a reference ID the user can quote.
        log.error("password reset email was not delivered", {
          code: result.error.code,
          referenceId: result.error.referenceId,
          requestId: ctx.requestId,
        });
      }
    } catch (err) {
      const appErr = appError("EMAIL_DELIVERY_FAILED", { cause: err, meta: { operation: "password reset email" } });
      log.error("password reset email could not be prepared", { code: appErr.code, referenceId: appErr.referenceId, requestId: ctx.requestId });
    }
  }
  return apiOk({ message: "If an account exists for this email, a reset link has been sent." }, ctx.requestId);
}, { allowAnonymous: true, operation: "password reset request" });
