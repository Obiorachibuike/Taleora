import { withAuth, apiOk, requireAdmin } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { users, projects, chapters, generationJobs, humanizationJobs, payments, subscriptions, aiModels, aiProviders, aiModelUsage } from "@/lib/db/schema";
import { count, sql, eq, inArray, and, isNull } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const db = await getDb();
  const num = (v: unknown) => Number(v ?? 0) || 0;

  const [
    [totalUsers],
    [activeUsers],
    [totalProjects],
    [totalChapters],
    [totalJobs],
    [failedJobs],
    [humanizationCount],
    [paymentsCount],
    [activeSubscriptions],
    [providerHealthy],
    [totalProviders],
    [totalModels],
    [enabledModels],
    usageRows,
  ] = await Promise.all([
    db.select({ c: count() }).from(users),
    db.select({ c: count() }).from(users).where(eq(users.status, "ACTIVE")),
    db.select({ c: count() }).from(projects).where(isNull(projects.deletedAt)),
    db.select({ c: count() }).from(chapters).where(isNull(chapters.deletedAt)),
    db.select({ c: count() }).from(generationJobs),
    db.select({ c: count() }).from(generationJobs).where(eq(generationJobs.status, "FAILED")),
    db.select({ c: count() }).from(humanizationJobs),
    db.select({ c: count() }).from(payments).where(eq(payments.status, "success")),
    db.select({ c: count() }).from(subscriptions).where(inArray(subscriptions.status, ["trialing", "active"])),
    db.select({ c: count() }).from(aiProviders).where(and(eq(aiProviders.healthStatus, "healthy"), eq(aiProviders.isEnabled, true))),
    db.select({ c: count() }).from(aiProviders),
    db.select({ c: count() }).from(aiModels),
    db.select({ c: count() }).from(aiModels).where(eq(aiModels.enabled, true)),
    db.select({
      tokensIn: sql<number>`coalesce(sum(${aiModelUsage.tokensIn}),0)::int`,
      tokensOut: sql<number>`coalesce(sum(${aiModelUsage.tokensOut}),0)::int`,
      cost: sql<number>`coalesce(sum(${aiModelUsage.costEstimated}),0)::float8`,
    }).from(aiModelUsage),
  ]);

  return apiOk({
    stats: {
      totalUsers: num(totalUsers?.c),
      activeUsers: num(activeUsers?.c),
      totalProjects: num(totalProjects?.c),
      totalChapters: num(totalChapters?.c),
      totalJobs: num(totalJobs?.c),
      failedJobs: num(failedJobs?.c),
      humanizationJobs: num(humanizationCount?.c),
      successfulPayments: num(paymentsCount?.c),
      activeSubscriptions: num(activeSubscriptions?.c),
      healthyProviders: num(providerHealthy?.c),
      totalModels: num(totalModels?.c),
      enabledModels: num(enabledModels?.c),
      totalProviders: num(totalProviders?.c),
      aiTokensIn: num(usageRows[0]?.tokensIn),
      aiTokensOut: num(usageRows[0]?.tokensOut),
      estimatedAiCost: num(usageRows[0]?.cost),
    },
  }, ctx.requestId);
}, { operation: "reading the admin overview" });
