import { withAuth, apiOk, parseBody, requireAdmin, appError, uuidParam } from "@/lib/api/handler";
import { aiProviderUpdateSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { aiProviders, adminAuditLogs } from "@/lib/db/schema";
import { eq, and, ne } from "drizzle-orm";
import { encryptSecret, isEncryptionEnabled } from "@/lib/security/encryption";
import { validateProviderUrl } from "@/lib/security/ssrf";
import { bumpConfigVersion } from "@/lib/ai/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "provider id");
  const db = await getDb();
  const rows = await db.select().from(aiProviders).where(eq(aiProviders.id, id)).limit(1);
  const provider = rows[0];
  if (!provider) throw appError("AI_PROVIDER_NOT_FOUND");
  return apiOk({ provider: { ...provider, apiKeyEncrypted: provider.apiKeyEncrypted ? "[stored]" : null } }, ctx.requestId);
}, { operation: "reading an AI provider" });

export const PATCH = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "provider id");
  const body = await parseBody(req, aiProviderUpdateSchema);
  const db = await getDb();
  const rows = await db.select().from(aiProviders).where(eq(aiProviders.id, id)).limit(1);
  const provider = rows[0];
  if (!provider) throw appError("AI_PROVIDER_NOT_FOUND");

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.name !== undefined) {
    const clash = await db.select({ id: aiProviders.id }).from(aiProviders).where(and(eq(aiProviders.name, body.name), ne(aiProviders.id, id))).limit(1);
    if (clash[0]) {
      throw appError("AI_PROVIDER_NAME_TAKEN", {
        message: `Another AI provider is already named "${body.name}", so the provider was not renamed.`,
        details: { fields: [{ field: "name", message: "This provider name is already in use." }] },
      });
    }
    updates.name = body.name;
  }
  if (body.adapterType !== undefined) updates.adapterType = body.adapterType;
  if (body.baseUrl !== undefined) {
    const check = validateProviderUrl(body.baseUrl, { allowPrivate: false });
    if (!check.ok) {
      throw appError("VALIDATION_FAILED", {
        message: `The provider base URL was rejected: ${check.reason ?? "it is not an allowed URL"}.`,
        action: "Use a public https:// URL for the provider.",
        details: { fields: [{ field: "baseUrl", message: check.reason ?? "Invalid provider URL." }] },
      });
    }
    updates.baseUrl = check.normalized ?? body.baseUrl;
  }
  if (body.description !== undefined) updates.description = body.description;
  if (body.isEnabled !== undefined) updates.isEnabled = body.isEnabled;
  if (body.timeoutMs !== undefined) updates.timeoutMs = body.timeoutMs;
  if (body.maxRetries !== undefined) updates.maxRetries = body.maxRetries;
  if (body.options !== undefined) updates.options = body.options;
  if (body.apiKey !== undefined) {
    if (body.apiKey) {
      if (!isEncryptionEnabled()) {
        throw appError("ENCRYPTION_KEY_MISSING", {
          message: "The API key was not saved because AI_CONFIG_ENCRYPTION_KEY is not configured, so provider keys cannot be encrypted.",
          action: "Set AI_CONFIG_ENCRYPTION_KEY (a random 32-byte key) in the deployment environment and restart the application, then save the API key again.",
          details: { fields: [{ field: "apiKey", message: "API keys cannot be stored until AI_CONFIG_ENCRYPTION_KEY is configured." }] },
          meta: { envMissing: ["AI_CONFIG_ENCRYPTION_KEY"] },
        });
      }
      updates.apiKeyEncrypted = encryptSecret(body.apiKey);
    } else {
      updates.apiKeyEncrypted = null;
    }
  }

  const [updated] = await db.update(aiProviders).set(updates).where(eq(aiProviders.id, provider.id)).returning();
  await db.insert(adminAuditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "provider.update", targetType: "ai_provider", targetId: provider.id, details: { changedKeys: Object.keys(updates).filter((k) => k !== "updatedAt" && k !== "apiKeyEncrypted"), apiKeyChanged: body.apiKey !== undefined } });
  await bumpConfigVersion(ctx.user!.id, `provider.update:${provider.name}`);
  return apiOk({ provider: { ...updated, apiKeyEncrypted: null } }, ctx.requestId);
}, { operation: "updating an AI provider" });

export const DELETE = withAuth(async (req, ctx) => {
  requireAdmin(ctx.user!);
  const id = uuidParam(ctx.params.id, "provider id");
  const db = await getDb();
  const rows = await db.select().from(aiProviders).where(eq(aiProviders.id, id)).limit(1);
  const provider = rows[0];
  if (!provider) throw appError("AI_PROVIDER_NOT_FOUND");
  if (!provider.isEnabled) {
    // Already disabled — say so instead of pretending to change something.
    return apiOk({ disabled: true, alreadyDisabled: true }, ctx.requestId);
  }
  await db.update(aiProviders).set({ isEnabled: false, updatedAt: new Date() }).where(eq(aiProviders.id, provider.id));
  await db.insert(adminAuditLogs).values({ id: crypto.randomUUID(), actorId: ctx.user!.id, action: "provider.disable", targetType: "ai_provider", targetId: provider.id, details: { name: provider.name } });
  await bumpConfigVersion(ctx.user!.id, `provider.disable:${provider.name}`);
  return apiOk({ disabled: true }, ctx.requestId);
}, { operation: "disabling an AI provider" });
