import { withAuth, apiOk, parseBody, requireAdmin, appError } from "@/lib/api/handler";
import { aiAssignmentSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { aiModelAssignments, aiModels, aiModelCapabilities, adminAuditLogs } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { bumpConfigVersion, getModelTasks } from "@/lib/ai/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const db = await getDb();
  const rows = await db.select().from(aiModelAssignments);
  const models = await db.select().from(aiModels);
  const capRows = await db.select().from(aiModelCapabilities);
  const capByModel = new Map<string, string[]>();
  for (const c of capRows as any[]) {
    const list = capByModel.get(c.modelId) ?? [];
    if (c.supported) list.push(c.task);
    capByModel.set(c.modelId, list);
  }
  const modelById = new Map(models.map((m: any) => [m.id, m]));
  const data = rows.map((a: any) => ({ ...a, model: modelById.get(a.modelId) ?? null, modelTasks: capByModel.get(a.modelId) ?? [] }));
  return apiOk({ assignments: data }, ctx.requestId);
}, { operation: "listing AI task assignments" });

export const POST = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const body = await parseBody(req, aiAssignmentSchema);
  const db = await getDb();
  const modelRows = await db.select().from(aiModels).where(eq(aiModels.id, body.modelId)).limit(1);
  const model = modelRows[0];
  if (!model) {
    throw appError("AI_MODEL_NOT_FOUND", {
      message: "The model selected for this assignment does not exist, so the assignment was not saved.",
      details: { fields: [{ field: "modelId", message: "modelId does not match any AI model." }] },
    });
  }
  if (!model.enabled) {
    throw appError("VALIDATION_FAILED", {
      message: `The model "${model.displayName}" is disabled, so it cannot be assigned to the ${body.task} task.`,
      action: "Enable the model first, or choose an enabled model.",
      details: { fields: [{ field: "modelId", message: "The selected model is disabled." }] },
    });
  }
  // capability validation — never assign a model to a task it doesn't support
  const tasks = await getModelTasks(model.id);
  if (!tasks.includes(body.task)) {
    throw appError("VALIDATION_FAILED", {
      message: `The model "${model.displayName}" does not support the ${body.task} task${tasks.length ? ` (it supports: ${tasks.join(", ")})` : " (no capabilities are recorded for it)"}.`,
      action: `Choose a model that supports ${body.task}, or add the ${body.task} capability to this model.`,
      details: { fields: [{ field: "task", message: `The selected model does not support ${body.task}.` }], supportedTasks: tasks },
    });
  }

  for (const fid of (body.fallbackModelIds ?? [])) {
    if (fid === model.id) continue;
    const m = (await db.select().from(aiModels).where(eq(aiModels.id, fid)).limit(1))[0];
    if (!m) {
      throw appError("AI_MODEL_NOT_FOUND", {
        message: `The fallback model ${fid} does not exist, so the assignment was not saved.`,
        details: { fields: [{ field: "fallbackModelIds", message: `Fallback model ${fid} was not found.` }] },
      });
    }
    if (!m.enabled) {
      throw appError("VALIDATION_FAILED", {
        message: `The fallback model "${m.displayName}" is disabled, so it cannot be used as a fallback.`,
        details: { fields: [{ field: "fallbackModelIds", message: `Fallback model "${m.displayName}" is disabled.` }] },
      });
    }
    const fTasks = await getModelTasks(m.id);
    if (!fTasks.includes(body.task)) {
      throw appError("VALIDATION_FAILED", {
        message: `The fallback model "${m.displayName}" does not support the ${body.task} task.`,
        details: { fields: [{ field: "fallbackModelIds", message: `Fallback model "${m.displayName}" does not support ${body.task}.` }] },
      });
    }
    // only same-provider fallbacks allowed — never silently move private manuscripts to another provider
    if (m.providerId !== model.providerId) {
      throw appError("VALIDATION_FAILED", {
        message: `The fallback model "${m.displayName}" belongs to a different provider than "${model.displayName}". Fallback models must use the same provider so manuscripts never move to another provider.`,
        details: { fields: [{ field: "fallbackModelIds", message: "Fallback models must belong to the same provider as the primary model." }] },
      });
    }
  }

  const existing = await db.select().from(aiModelAssignments).where(eq(aiModelAssignments.task, body.task)).limit(1);
  let row;
  if (existing[0]) {
    [row] = await db.update(aiModelAssignments).set({
      modelId: body.modelId,
      fallbackModelIds: body.fallbackModelIds ?? [],
      isDefault: body.isDefault ?? true,
      isEnabled: body.isEnabled ?? true,
      updatedAt: new Date(),
    }).where(eq(aiModelAssignments.id, existing[0].id)).returning();
  } else {
    [row] = await db.insert(aiModelAssignments).values({
      id: crypto.randomUUID(),
      task: body.task,
      modelId: body.modelId,
      fallbackModelIds: body.fallbackModelIds ?? [],
      isDefault: body.isDefault ?? true,
      isEnabled: body.isEnabled ?? true,
    }).returning();
  }

  await db.insert(adminAuditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "assignment.upsert", targetType: "assignment", targetId: row.id, details: { task: body.task, modelId: body.modelId } });
  await bumpConfigVersion(ctx.user!.id, `assignment.upsert:${body.task}`);
  return apiOk({ assignment: row, updatedExisting: !!existing[0] }, ctx.requestId);
}, { operation: "saving an AI task assignment" });
