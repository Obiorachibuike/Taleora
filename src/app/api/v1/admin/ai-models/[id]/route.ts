import { withAuth, apiOk, parseBody, requireAdmin, appError, uuidParam } from "@/lib/api/handler";
import { aiModelUpdateSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { aiModels, aiModelCapabilities, aiModelAssignments, adminAuditLogs } from "@/lib/db/schema";
import { eq, and, ne, or, sql } from "drizzle-orm";
import { bumpConfigVersion } from "@/lib/ai/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const PATCH = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "model id");
  const body = await parseBody(req, aiModelUpdateSchema);
  const db = await getDb();
  const rows = await db.select().from(aiModels).where(eq(aiModels.id, id)).limit(1);
  const model = rows[0];
  if (!model) throw appError("AI_MODEL_NOT_FOUND");

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  for (const f of ["name", "modelId", "displayName", "contextWindow", "maxOutputTokens", "supportsStreaming", "supportsStructured", "supportsImages", "supportsEmbeddings", "enabled", "priority", "costPer1kInput", "costPer1kOutput"] as const) {
    if ((body as any)[f] !== undefined) updates[f] = (body as any)[f];
  }
  if (body.modelId !== undefined && body.modelId !== model.modelId) {
    const clash = await db.select({ id: aiModels.id }).from(aiModels).where(and(eq(aiModels.providerId, model.providerId), eq(aiModels.modelId, body.modelId), ne(aiModels.id, id))).limit(1);
    if (clash[0]) {
      throw appError("AI_MODEL_ALREADY_EXISTS", {
        message: `Another model with the identifier "${body.modelId}" is already registered for this provider, so the model was not changed.`,
        details: { fields: [{ field: "modelId", message: "This model identifier is already registered for the provider." }] },
      });
    }
  }
  const [updated] = await db.update(aiModels).set(updates).where(eq(aiModels.id, model.id)).returning();

  // update capability set
  if (body.tasks !== undefined) {
    await db.delete(aiModelCapabilities).where(eq(aiModelCapabilities.modelId, model.id));
    for (const task of body.tasks) {
      await db.insert(aiModelCapabilities).values({ id: crypto.randomUUID(), modelId: model.id, task, supported: true });
    }
  }

  await db.insert(adminAuditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "model.update", targetType: "ai_model", targetId: model.id, details: { changedKeys: Object.keys(updates).filter((k) => k !== "updatedAt"), tasksChanged: body.tasks !== undefined } });
  await bumpConfigVersion(ctx.user!.id, `model.update:${model.name}`);
  return apiOk({ model: updated, tasks: body.tasks }, ctx.requestId);
}, { operation: "updating an AI model" });

export const DELETE = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "model id");
  const db = await getDb();
  const rows = await db.select().from(aiModels).where(eq(aiModels.id, id)).limit(1);
  const model = rows[0];
  if (!model) throw appError("AI_MODEL_NOT_FOUND");
  if (!model.enabled) {
    return apiOk({ disabled: true, alreadyDisabled: true }, ctx.requestId);
  }
  // A model that is still assigned to a task must not be disabled silently: generation
  // for that task would break. Report exactly which tasks are affected.
  const assignments = await db.select().from(aiModelAssignments).where(
    and(
      eq(aiModelAssignments.isEnabled, true),
      or(eq(aiModelAssignments.modelId, id), sql`${aiModelAssignments.fallbackModelIds} @> ${JSON.stringify([id])}::jsonb`)
    )
  );
  if (assignments.length > 0) {
    throw appError("AI_MODEL_IN_USE", {
      message: `The model "${model.displayName}" is assigned to ${assignments.map((a: any) => a.task).join(", ")}, so disabling it would break generation for ${assignments.length === 1 ? "that task" : "those tasks"}.`,
      action: "Assign a different model to those tasks first, then disable this model.",
      details: { tasks: assignments.map((a: any) => a.task) },
    });
  }
  await db.update(aiModels).set({ enabled: false, updatedAt: new Date() }).where(eq(aiModels.id, model.id));
  await db.insert(adminAuditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "model.disable", targetType: "ai_model", targetId: model.id, details: { name: model.name } });
  await bumpConfigVersion(ctx.user!.id, `model.disable:${model.name}`);
  return apiOk({ disabled: true }, ctx.requestId);
}, { operation: "disabling an AI model" });
