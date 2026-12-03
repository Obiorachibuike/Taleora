import { withAuth, parseBody, jsonWithSession } from "@/lib/api/handler";
import { registerSchema } from "@/lib/validation/schemas";
import { registerUser } from "@/lib/auth/service";
import { clientIp } from "@/lib/security/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, registerSchema);
  const { user, sessionToken, emailVerification, planMissing } = await registerUser({
    email: body.email,
    name: body.name,
    password: body.password,
    meta: { ipAddress: clientIp(req), userAgent: req.headers.get("user-agent") },
  });

  // The account exists and the session is active. Report email delivery honestly:
  // a verification email that was not delivered must not be reported as sent.
  const emailVerificationSent = emailVerification.delivered;
  const emailDeliveryError = emailVerification.error
    ? { code: emailVerification.error.code, message: emailVerification.error.message, action: emailVerification.error.action, referenceId: emailVerification.error.referenceId }
    : null;

  return jsonWithSession(
    {
      user: sanitize(user),
      emailVerificationSent,
      emailDeliveryError,
      planMissing,
      ...(planMissing
        ? { planWarning: "The default 'free' plan is missing from the database, so no credits were added to this account. An administrator must run the database seed." }
        : {}),
    },
    ctx.requestId,
    sessionToken
  );
}, { allowAnonymous: true, operation: "user registration" });

function sanitize(u: any) {
  return { id: u.id, email: u.email, name: u.name, role: u.role, emailVerifiedAt: u.emailVerifiedAt };
}
