import { withAuth, apiOk, parseBody, requireAdmin, appError, uuidParam } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { featureFlags } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  description: z.string().max(500).nullable().optional(),
}).refine((b) => b.enabled !== undefined || b.description !== undefined, { message: "Provide enabled and/or description to update." });

export const PATCH = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "feature flag id");
  const body = await parseBody(req, patchSchema);
  const db = await getDb();
  const rows = await db.select().from(featureFlags).where(eq(featureFlags.id, id)).limit(1);
  const flag = rows[0];
  if (!flag) throw appError("FEATURE_FLAG_NOT_FOUND", { details: { flagId: id } });
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.enabled !== undefined) updates.enabled = body.enabled;
  if (body.description !== undefined) updates.description = body.description;
  const [updated] = await db.update(featureFlags).set(updates).where(eq(featureFlags.id, flag.id)).returning();
  return apiOk({ flag: updated }, ctx.requestId);
}, { operation: "updating a feature flag" });
