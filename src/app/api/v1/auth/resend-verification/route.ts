import { z } from "zod";
import { withAuth, parseBody, apiOk, appError } from "@/lib/api/handler";
import { sendVerificationEmailForUser } from "@/lib/auth/verification";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (req, ctx) => {
  await parseBody(req, z.object({}));
  if (ctx.user!.emailVerifiedAt) {
    throw appError("CONFLICT", {
      message: "This email address is already verified, so no new verification email was sent.",
      action: "Continue to the dashboard.",
    });
  }
  const result = await sendVerificationEmailForUser(ctx.user!.id);
  if (!result.userFound) {
    throw appError("USER_NOT_FOUND", { meta: { operation: "resending the verification email" } });
  }
  if (!result.delivered) {
    // The user is authenticated, so the real delivery failure can be reported.
    throw result.error ?? appError("EMAIL_DELIVERY_FAILED", { meta: { operation: "resending the verification email" } });
  }
  return apiOk({ queued: true, delivered: true }, ctx.requestId);
}, { operation: "resending the verification email" });
