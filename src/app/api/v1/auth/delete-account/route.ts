import { withAuth, parseBody, apiOk, clearSessionCookie, appError } from "@/lib/api/handler";
import { deleteAccountSchema } from "@/lib/validation/schemas";
import { deleteAccount } from "@/lib/auth/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, deleteAccountSchema);
  // The confirmation phrase must match the account name exactly (case-insensitive), so a
  // mistyped or replayed request cannot delete the account by accident.
  const expected = (ctx.user!.name ?? "").trim().toLowerCase();
  if (expected && body.name.trim().toLowerCase() !== expected) {
    throw appError("VALIDATION_FAILED", {
      message: "The confirmation text does not match your account name, so the account was not deleted.",
      action: `Type your name exactly as shown on your profile ("${ctx.user!.name}") to confirm.`,
      details: { fields: [{ field: "name", message: "name must match the account name." }] },
    });
  }
  await deleteAccount(ctx.user!.id, body.password);
  const res = apiOk({ deleted: true }, ctx.requestId);
  clearSessionCookie(res);
  return res;
}, { operation: "deleting your account" });
