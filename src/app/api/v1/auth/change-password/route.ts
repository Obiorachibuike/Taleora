import { withAuth, parseBody, apiOk } from "@/lib/api/handler";
import { changePasswordSchema } from "@/lib/validation/schemas";
import { changePassword } from "@/lib/auth/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Password change. `changePassword` verifies the current password, rejects a weak new
 * password and revokes every existing session, so the response tells the user to sign in
 * again with the new password.
 */
export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, changePasswordSchema);
  await changePassword(ctx.user!.id, body.currentPassword, body.newPassword);
  return apiOk({ changed: true, sessionsRevoked: true }, ctx.requestId);
}, { operation: "changing your password" });
