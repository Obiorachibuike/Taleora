import { withAuth, apiOk, parseBody, requireAdmin, appError, uuidParam } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { aiModels, aiProviders, aiModelHealth } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { buildAdapter } from "@/lib/ai/router";
import { toAppError } from "@/lib/errors";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ prompt: z.string().max(4000).default("Reply with exactly: OK") });

/** Test a model with a real generation request. The outcome is reported, never thrown. */
export const POST = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const body = await parseBody(req, schema);
  const modelId = uuidParam(ctx.params.id, "model id");
  const db = await getDb();
  const modelRows = await db.select().from(aiModels).where(eq(aiModels.id, modelId)).limit(1);
  const model = modelRows[0];
  if (!model) throw appError("AI_MODEL_NOT_FOUND");
  const providerRows = await db.select().from(aiProviders).where(eq(aiProviders.id, model.providerId)).limit(1);
  const provider = providerRows[0];
  if (!provider) {
    throw appError("AI_PROVIDER_NOT_FOUND", {
      message: `The provider for the model "${model.displayName}" no longer exists, so the model cannot be tested.`,
      meta: { modelId: model.id, providerId: model.providerId },
    });
  }
  if (!model.enabled) {
    throw appError("AI_MODEL_DISABLED", {
      message: `The model "${model.displayName}" is disabled, so it was not tested.`,
      action: "Enable the model in Admin → AI Models, then run the test again.",
    });
  }
  if (!provider.isEnabled) {
    throw appError("AI_PROVIDER_DISABLED", {
      message: `The provider "${provider.name}" is disabled, so the model was not tested.`,
      action: "Enable the provider in Admin → AI Providers, then run the test again.",
    });
  }

  const started = Date.now();
  try {
    const adapter = buildAdapter(provider);
    const result = await adapter.generateText({ system: "You are a test harness.", prompt: body.prompt, model: model.modelId ?? "", maxTokens: 100 });
    const latencyMs = Date.now() - started;
    await db.insert(aiModelHealth).values({ id: crypto.randomUUID(), modelId: model.id, providerId: provider.id, healthy: true, latencyMs });
    return apiOk({ ok: true, modelId: model.modelId, output: result.text.slice(0, 2000), latencyMs, tokensIn: result.tokensIn, tokensOut: result.tokensOut }, ctx.requestId);
  } catch (err) {
    // The admin needs the exact reason: classified code + client-safe message + reference ID.
    const appErr = toAppError(err, { operation: "testing an AI model", provider: provider.name, model: model.modelId });
    const latencyMs = Date.now() - started;
    await db.insert(aiModelHealth).values({ id: crypto.randomUUID(), modelId: model.id, providerId: provider.id, healthy: false, latencyMs, errorMessage: `${appErr.code}: ${appErr.message}`.slice(0, 500) });
    return apiOk(
      {
        ok: false,
        error: { code: appErr.code, message: appErr.message, action: appErr.action ?? null, referenceId: appErr.referenceId, retryable: appErr.retryable },
        latencyMs,
      },
      ctx.requestId
    );
  }
}, { operation: "testing an AI model" });
