import { withAuth, apiOk, requireAdmin, parseBody, appError } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { featureFlags } from "@/lib/db/schema";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createSchema = z.object({
  key: z.string().trim().min(1, "A flag key is required.").max(80).regex(/^[a-z0-9][a-z0-9_.-]*$/i, "The flag key may only contain letters, digits, dots, underscores and hyphens, and must start with a letter or digit."),
  description: z.string().max(500).optional(),
  enabled: z.boolean().default(false),
});

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const db = await getDb();
  const rows = await db.select().from(featureFlags).orderBy(asc(featureFlags.key));
  return apiOk({ flags: rows }, ctx.requestId);
}, { operation: "listing feature flags" });

export const POST = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const body = await parseBody(req, createSchema);
  const db = await getDb();
  const existing = await db.select({ id: featureFlags.id }).from(featureFlags).where(eq(featureFlags.key, body.key)).limit(1);
  if (existing[0]) {
    throw appError("FEATURE_FLAG_ALREADY_EXISTS", {
      message: `A feature flag with the key "${body.key}" already exists, so a duplicate was not created.`,
      details: { key: body.key },
    });
  }
  const [row] = await db.insert(featureFlags).values({
    id: crypto.randomUUID(),
    key: body.key,
    enabled: body.enabled,
    description: body.description ?? null,
  }).returning();
  return apiOk({ flag: row, created: true }, ctx.requestId);
}, { operation: "creating a feature flag" });
