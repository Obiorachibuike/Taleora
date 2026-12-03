import { withAuth, apiOk, parseBody, requireAdmin, appError } from "@/lib/api/handler";
import { aiProviderCreateSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { aiProviders, adminAuditLogs } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { encryptSecret, isEncryptionEnabled } from "@/lib/security/encryption";
import { validateProviderUrl } from "@/lib/security/ssrf";
import { bumpConfigVersion } from "@/lib/ai/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const db = await getDb();
  const rows = await db.select().from(aiProviders).orderBy(aiProviders.name);
  // never return raw encrypted keys
  const data = (rows as any[]).map((p) => ({ ...p, apiKeyEncrypted: p.apiKeyEncrypted ? "[stored]" : null }));
  return apiOk({ providers: data }, ctx.requestId);
}, { operation: "listing AI providers" });

export const POST = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const body = await parseBody(req, aiProviderCreateSchema);

  const check = validateProviderUrl(body.baseUrl, { allowPrivate: false });
  if (!check.ok) {
    throw appError("VALIDATION_FAILED", {
      message: `The provider base URL was rejected: ${check.reason ?? "it is not an allowed URL"}.`,
      action: "Use a public https:// URL for the provider.",
      details: { fields: [{ field: "baseUrl", message: check.reason ?? "Invalid provider URL." }] },
    });
  }
  // Saving an API key without an encryption key would silently drop the key.
  if (body.apiKey && !isEncryptionEnabled()) {
    throw appError("ENCRYPTION_KEY_MISSING", {
      message: "The API key was not saved because AI_CONFIG_ENCRYPTION_KEY is not configured, so provider keys cannot be encrypted.",
      action: "Set AI_CONFIG_ENCRYPTION_KEY (a random 32-byte key) in the deployment environment and restart the application, or create the provider without an API key for now.",
      details: { fields: [{ field: "apiKey", message: "API keys cannot be stored until AI_CONFIG_ENCRYPTION_KEY is configured." }] },
      meta: { envMissing: ["AI_CONFIG_ENCRYPTION_KEY"] },
    });
  }

  const db = await getDb();
  const existing = await db.select({ id: aiProviders.id }).from(aiProviders).where(eq(aiProviders.name, body.name)).limit(1);
  if (existing[0]) {
    throw appError("AI_PROVIDER_NAME_TAKEN", {
      message: `An AI provider named "${body.name}" already exists, so the provider was not created.`,
      details: { fields: [{ field: "name", message: "This provider name is already in use." }] },
    });
  }

  const encrypted = body.apiKey ? encryptSecret(body.apiKey) : null;
  const [row] = await db.insert(aiProviders).values({
    id: crypto.randomUUID(),
    name: body.name,
    adapterType: body.adapterType,
    baseUrl: check.normalized ?? body.baseUrl,
    apiKeyEncrypted: encrypted,
    isEnabled: body.isEnabled ?? true,
    description: body.description ?? null,
    timeoutMs: body.timeoutMs ?? 60000,
    maxRetries: body.maxRetries ?? 3,
    options: (body.options ?? {}) as any,
    healthStatus: "unknown",
  }).returning();

  await db.insert(adminAuditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "provider.create", targetType: "ai_provider", targetId: row.id, details: { name: row.name, adapterType: row.adapterType, apiKeyStored: !!encrypted } });
  await bumpConfigVersion(ctx.user!.id, `provider.create:${row.name}`);
  return apiOk({ provider: { ...row, apiKeyEncrypted: null }, apiKeyStored: !!encrypted }, ctx.requestId);
}, { operation: "creating an AI provider" });
