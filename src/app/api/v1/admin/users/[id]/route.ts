import { withAuth, apiOk, parseBody, requireAdmin, requireSuperAdmin, appError, uuidParam } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { users, projects, sessions, auditLogs } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const patchSchema = z.object({
  status: z.enum(["ACTIVE", "SUSPENDED", "DELETED"]).optional(),
  role: z.enum(["USER", "ADMIN", "SUPER_ADMIN"]).optional(),
  name: z.string().trim().min(1).max(120).optional(),
});

/** Never expose password hashes or other credentials to the admin client. */
function sanitizeUser(u: any) {
  const { passwordHash, ...rest } = u;
  return { ...rest, hasPassword: !!passwordHash };
}

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "user id");
  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.id, id)).limit(1);
  const u = rows[0];
  if (!u) throw appError("USER_NOT_FOUND");
  const projRows = await db.select().from(projects).where(and(eq(projects.userId, u.id), isNull(projects.deletedAt))).limit(20);
  return apiOk({ user: sanitizeUser(u), projects: projRows }, ctx.requestId);
}, { operation: "reading a user" });

export const PATCH = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "user id");
  const body = await parseBody(req, patchSchema);
  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.id, id)).limit(1);
  const u = rows[0];
  if (!u) throw appError("USER_NOT_FOUND");
  const changes: string[] = [];

  // privilege changes: SUPER_ADMIN-only
  if (body.role !== undefined && body.role !== u.role) {
    requireSuperAdmin(ctx.user!);
    // an administrator cannot change their own role
    if (u.id === ctx.user!.id) {
      throw appError("SELF_CHANGE_FORBIDDEN", {
        message: "You cannot change your own role, so the account was not modified.",
        details: { fields: [{ field: "role", message: "Your own role cannot be changed." }] },
      });
    }
    await db.insert(auditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "user.role_change", resourceType: "user", resourceId: u.id, details: { from: u.role, to: body.role } });
    await db.update(users).set({ role: body.role, updatedAt: new Date() }).where(eq(users.id, u.id));
    changes.push("role");
  }
  if (body.status !== undefined && body.status !== u.status) {
    requireSuperAdmin(ctx.user!);
    if (u.id === ctx.user!.id && (body.status === "SUSPENDED" || body.status === "DELETED")) {
      throw appError("SELF_CHANGE_FORBIDDEN", {
        message: "You cannot suspend or delete your own account, so the account was not modified.",
        details: { fields: [{ field: "status", message: "Your own account cannot be suspended or deleted." }] },
      });
    }
    await db.insert(auditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "user.status_change", resourceType: "user", resourceId: u.id, details: { from: u.status, to: body.status } });
    await db.update(users).set({ status: body.status, deletedAt: body.status === "DELETED" ? new Date() : null, updatedAt: new Date() }).where(eq(users.id, u.id));
    // A suspended or deleted account must lose access immediately.
    if (body.status === "SUSPENDED" || body.status === "DELETED") {
      await db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, u.id), isNull(sessions.revokedAt)));
    }
    changes.push("status");
  }
  if (body.name !== undefined && body.name !== u.name) {
    await db.update(users).set({ name: body.name, updatedAt: new Date() }).where(eq(users.id, u.id));
    changes.push("name");
  }
  const updated = (await db.select().from(users).where(eq(users.id, u.id)).limit(1))[0];
  return apiOk({ user: sanitizeUser(updated), changed: changes }, ctx.requestId);
}, { operation: "updating a user" });
