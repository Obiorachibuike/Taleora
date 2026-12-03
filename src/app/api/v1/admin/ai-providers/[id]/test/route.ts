import { withAuth, apiOk, parseBody, requireAdmin, appError, uuidParam } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { aiProviders, aiModels, aiModelHealth } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { buildAdapter } from "@/lib/ai/router";
import { toAppError } from "@/lib/errors";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ modelId: z.string().uuid().optional(), prompt: z.string().max(4000).default("Say hello in one short sentence.") });

export const POST = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "provider id");
  const body = await parseBody(req, schema);
  const db = await getDb();
  const providerRows = await db.select().from(aiProviders).where(eq(aiProviders.id, id)).limit(1);
  const provider = providerRows[0];
  if (!provider) throw appError("AI_PROVIDER_NOT_FOUND");
  if (!provider.isEnabled) {
    throw appError("AI_PROVIDER_DISABLED", {
      message: `The provider "${provider.name}" is disabled, so it was not tested.`,
      action: "Enable the provider in Admin → AI Providers, then run the test again.",
    });
  }

  let model: any;
  if (body.modelId) {
    model = (await db.select().from(aiModels).where(eq(aiModels.id, body.modelId)).limit(1))[0];
    if (!model) {
      throw appError("AI_MODEL_NOT_FOUND", {
        message: `No AI model with id ${body.modelId} exists, so there was nothing to test.`,
        details: { fields: [{ field: "modelId", message: "modelId does not match any AI model." }] },
      });
    }
    if (model.providerId !== provider.id) {
      throw appError("VALIDATION_FAILED", {
        message: `The model "${model.displayName}" belongs to a different provider than "${provider.name}", so it cannot be used for this test.`,
        details: { fields: [{ field: "modelId", message: "The selected model does not belong to this provider." }] },
      });
    }
  } else {
    model = (await db.select().from(aiModels).where(eq(aiModels.providerId, provider.id)).limit(1))[0];
  }
  if (!model) {
    throw appError("AI_MODEL_NOT_FOUND", {
      message: `No AI model is configured for the provider "${provider.name}", so there was nothing to test.`,
      action: "Add a model for this provider in Admin → AI Models, then run the test again.",
    });
  }

  const started = Date.now();
  try {
    const adapter = buildAdapter(provider);
    const result = await adapter.generateText({ system: "You are a helpful writing assistant.", prompt: body.prompt, model: model.modelId ?? "", maxTokens: 200 });
    const latencyMs = Date.now() - started;
    await db.insert(aiModelHealth).values({ id: crypto.randomUUID(), modelId: model.id, providerId: provider.id, healthy: true, latencyMs });
    return apiOk({ ok: true, modelName: model.displayName, modelId: model.modelId, latencyMs, output: result.text.slice(0, 2000), tokensIn: result.tokensIn, tokensOut: result.tokensOut }, ctx.requestId);
  } catch (err) {
    const appErr = toAppError(err, { operation: "testing an AI provider", provider: provider.name, model: model.modelId });
    const latencyMs = Date.now() - started;
    await db.insert(aiModelHealth).values({ id: crypto.randomUUID(), modelId: model.id, providerId: provider.id, healthy: false, latencyMs, errorMessage: `${appErr.code}: ${appErr.message}`.slice(0, 500) });
    return apiOk(
      {
        ok: false,
        modelName: model.displayName,
        error: { code: appErr.code, message: appErr.message, action: appErr.action ?? null, referenceId: appErr.referenceId, retryable: appErr.retryable },
        latencyMs,
      },
      ctx.requestId
    );
  }
}, { operation: "testing an AI provider" });
