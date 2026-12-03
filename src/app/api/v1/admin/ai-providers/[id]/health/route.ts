import { withAuth, apiOk, requireAdmin, appError, uuidParam } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { aiProviders, aiModels, adminAuditLogs } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { buildAdapter, recordHealth } from "@/lib/ai/router";
import { toAppError } from "@/lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "provider id");
  const db = await getDb();
  const rows = await db.select().from(aiProviders).where(eq(aiProviders.id, id)).limit(1);
  const provider = rows[0];
  if (!provider) throw appError("AI_PROVIDER_NOT_FOUND");

  const modelRows = await db.select().from(aiModels).where(eq(aiModels.providerId, provider.id)).limit(5);
  const results: Array<Record<string, unknown>> = [];
  for (const m of modelRows) {
    try {
      const adapter = buildAdapter(provider);
      const probe = await adapter.checkHealth();
      await recordHealth(m.id, provider.id, probe.healthy, probe.latencyMs, probe.error);
      results.push({ modelId: m.id, modelName: m.name, healthy: probe.healthy, latencyMs: probe.latencyMs ?? null, code: probe.code ?? null, error: probe.error ?? null });
    } catch (err) {
      const appErr = toAppError(err, { operation: "checking AI provider health", provider: provider.name, model: m.modelId });
      await recordHealth(m.id, provider.id, false, undefined, `${appErr.code}: ${appErr.message}`);
      results.push({ modelId: m.id, modelName: m.name, healthy: false, latencyMs: null, code: appErr.code, error: appErr.message, referenceId: appErr.referenceId });
    }
  }
  // A provider with no models has nothing to probe — it is not "healthy".
  const healthStatus = results.length === 0 ? "unknown" : results.every((r) => r.healthy) ? "healthy" : results.some((r) => r.healthy) ? "degraded" : "unhealthy";
  await db.update(aiProviders).set({ healthStatus, lastHealthCheckedAt: new Date() }).where(eq(aiProviders.id, provider.id));
  await db.insert(adminAuditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "provider.health_check", targetType: "ai_provider", targetId: provider.id, details: { modelCount: results.length, healthStatus } });
  return apiOk({ providerId: provider.id, healthStatus, results }, ctx.requestId);
}, { operation: "checking AI provider health" });
