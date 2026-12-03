import { withAuth, apiOk, appError, uuidParam } from "@/lib/api/handler";
import { listSessions, revokeSessionById } from "@/lib/auth/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  const rows = await listSessions(ctx.user!.id);
  return apiOk({ sessions: rows }, ctx.requestId);
}, { operation: "listing active sessions" });

export const DELETE = withAuth(async (req, ctx) => {
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (!id) {
    throw appError("MISSING_REQUIRED_FIELD", {
      message: "The session id is required to revoke a session.",
      details: { fields: [{ field: "id", message: "id is required." }] },
      meta: { operation: "revoking a session" },
    });
  }
  const sessionId = uuidParam(id, "session id");
  const revoked = await revokeSessionById(ctx.user!.id, sessionId);
  if (revoked === 0) {
    throw appError("AUTH_SESSION_NOT_FOUND", {
      message: "That session does not exist or has already been revoked.",
      details: { sessionId },
    });
  }
  return apiOk({ revoked: true, sessionId }, ctx.requestId);
}, { operation: "revoking a session" });
