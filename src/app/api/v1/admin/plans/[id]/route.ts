import { withAuth, apiOk, parseBody, requireAdmin, appError, uuidParam } from "@/lib/api/handler";
import { planUpdateSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { plans, subscriptions } from "@/lib/db/schema";
import { and, eq, inArray } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const PATCH = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "plan id");
  const body = await parseBody(req, planUpdateSchema);
  const db = await getDb();
  const rows = await db.select().from(plans).where(eq(plans.id, id)).limit(1);
  const plan = rows[0];
  if (!plan) throw appError("PLAN_NOT_FOUND", { details: { planId: id } });
  if (Object.keys(body).length === 0) {
    throw appError("MISSING_REQUIRED_FIELD", {
      message: "No plan fields were provided, so nothing was changed.",
      action: "Change at least one field and save again.",
    });
  }
  const updates: Record<string, unknown> = { ...body, updatedAt: new Date() };
  if (body.code !== undefined && body.code !== plan.code) {
    const clash = await db.select({ id: plans.id }).from(plans).where(eq(plans.code, body.code)).limit(1);
    if (clash[0]) {
      throw appError("CONFLICT", {
        message: `Another plan already uses the code "${body.code}", so the plan was not updated.`,
        action: "Choose a different plan code.",
        details: { fields: [{ field: "code", message: "code must be unique." }] },
      });
    }
  }
  const [updated] = await db.update(plans).set(updates).where(eq(plans.id, plan.id)).returning();
  return apiOk({ plan: updated }, ctx.requestId);
}, { operation: "updating a plan" });

export const DELETE = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "plan id");
  const db = await getDb();
  const rows = await db.select().from(plans).where(eq(plans.id, id)).limit(1);
  const plan = rows[0];
  if (!plan) throw appError("PLAN_NOT_FOUND", { details: { planId: id } });
  if (plan.code === "free") {
    throw appError("CONFLICT", {
      message: "The free plan cannot be deactivated because every new account is placed on it.",
      action: "Change the free plan's limits instead of deactivating it.",
      details: { code: plan.code },
    });
  }
  if (!plan.isActive) {
    return apiOk({ deactivated: true, alreadyDeactivated: true, planId: plan.id }, ctx.requestId);
  }
  // A plan that still has live subscriptions must stay selectable for billing; deactivation
  // blocks new sign-ups only, which is what `isActive: false` does.
  const live = await db.select({ id: subscriptions.id }).from(subscriptions)
    .where(and(eq(subscriptions.planId, plan.id), inArray(subscriptions.status, ["trialing", "active"])))
    .limit(1);
  await db.update(plans).set({ isActive: false, updatedAt: new Date() }).where(eq(plans.id, plan.id));
  return apiOk({ deactivated: true, alreadyDeactivated: false, activeSubscriptions: live.length > 0, planId: plan.id }, ctx.requestId);
}, { operation: "deactivating a plan" });
