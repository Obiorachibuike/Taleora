import { withAuth, apiOk, requireAdmin, queryInt } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { aiModelUsage, aiModels, aiProviders } from "@/lib/db/schema";
import { sql, desc, eq } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const url = new URL(req.url);
  const limit = queryInt(url, "limit", 50, { min: 1, max: 200 });
  const db = await getDb();
  const rows = await db.select({
    modelId: aiModelUsage.modelId,
    modelName: aiModels.displayName,
    modelIdentifier: aiModels.modelId,
    providerName: aiProviders.name,
    task: aiModelUsage.task,
    tokensIn: sql<number>`coalesce(sum(${aiModelUsage.tokensIn}),0)::int`,
    tokensOut: sql<number>`coalesce(sum(${aiModelUsage.tokensOut}),0)::int`,
    cost: sql<number>`coalesce(sum(${aiModelUsage.costEstimated}),0)::float8`,
    calls: sql<number>`count(*)::int`,
    lastUsed: sql<string | null>`max(${aiModelUsage.createdAt})::text`,
  })
    .from(aiModelUsage)
    .leftJoin(aiModels, eq(aiModels.id, aiModelUsage.modelId))
    .leftJoin(aiProviders, eq(aiProviders.id, aiModels.providerId))
    .groupBy(aiModelUsage.modelId, aiModelUsage.task, aiModels.displayName, aiModels.modelId, aiProviders.name)
    .orderBy(desc(sql`sum(${aiModelUsage.tokensIn})`))
    .limit(limit);
  return apiOk({ usage: rows }, ctx.requestId);
}, { operation: "reading AI usage" });
