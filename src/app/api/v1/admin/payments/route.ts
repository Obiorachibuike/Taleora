import { withAuth, apiOk, requireAdmin, queryInt } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { payments, users } from "@/lib/db/schema";
import { desc, eq, sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const url = new URL(req.url);
  const limit = queryInt(url, "limit", 100, { min: 1, max: 500 });
  const db = await getDb();
  const rows = await db.select({
    id: payments.id,
    userId: payments.userId,
    userEmail: users.email,
    provider: payments.provider,
    reference: payments.reference,
    providerPaymentId: payments.providerPaymentId,
    amount: payments.amount,
    currency: payments.currency,
    status: payments.status,
    subscriptionId: payments.subscriptionId,
    createdAt: payments.createdAt,
  })
    .from(payments)
    .leftJoin(users, eq(users.id, payments.userId))
    .orderBy(desc(payments.createdAt))
    .limit(limit);
  const totals = await db.select({
    // float8 keeps very large totals from overflowing int4 and avoids string values from bigint.
    total: sql<number>`coalesce(sum(${payments.amount}) filter (where ${payments.status} = 'success'),0)::float8`,
    count: sql<number>`count(*)::int`,
    successful: sql<number>`count(*) filter (where ${payments.status} = 'success')::int`,
  }).from(payments);
  return apiOk({
    payments: rows,
    totals: {
      total: Number(totals[0]?.total ?? 0) || 0,
      count: Number(totals[0]?.count ?? 0) || 0,
      successful: Number(totals[0]?.successful ?? 0) || 0,
    },
  }, ctx.requestId);
}, { operation: "reading payments" });
