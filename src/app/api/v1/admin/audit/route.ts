import { withAuth, apiOk, requireAdmin, queryInt } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { adminAuditLogs, users } from "@/lib/db/schema";
import { desc, eq } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const url = new URL(req.url);
  const limit = queryInt(url, "limit", 100, { min: 1, max: 500 });
  const db = await getDb();
  const rows = await db.select({
    id: adminAuditLogs.id,
    actorId: adminAuditLogs.actorId,
    actorEmail: users.email,
    action: adminAuditLogs.action,
    targetType: adminAuditLogs.targetType,
    targetId: adminAuditLogs.targetId,
    details: adminAuditLogs.details,
    ipAddress: adminAuditLogs.ipAddress,
    userAgent: adminAuditLogs.userAgent,
    createdAt: adminAuditLogs.createdAt,
  })
    .from(adminAuditLogs)
    .leftJoin(users, eq(users.id, adminAuditLogs.actorId))
    .orderBy(desc(adminAuditLogs.createdAt))
    .limit(limit);
  return apiOk({ logs: rows }, ctx.requestId);
}, { operation: "reading the admin audit log" });
