/**
 * AI router — resolves the model assigned to a task and executes the request with
 * same-provider fallback.
 *
 * Error handling:
 *   - configuration problems (no assignment, disabled provider/model, missing or
 *     undecryptable API key) fail fast with the exact cause;
 *   - provider failures keep their classification (rate limit, insufficient credits,
 *     timeout, invalid model, …) instead of collapsing into "all models failed";
 *   - fallback is only attempted when the failure is model-specific; provider-wide
 *     failures (invalid key, no credits) would fail identically for every model;
 *   - when several models were tried, every attempt is listed in `details.attempts`.
 */
import { getDb } from "@/lib/db";
import { aiProviders, aiModels, aiModelAssignments, aiModelCapabilities, aiModelHealth, aiModelUsage, adminSettings, aiModelConfigVersions } from "@/lib/db/schema";
import { eq, and, desc } from "drizzle-orm";
import type { AITask, AIProvider, GenerationRequest, GenerationResult, ImageGenerationRequest, ImageGenerationResult, HumanizationRequest, StreamChunk } from "@/shared/types";
import { decryptSecret, isEncryptionEnabled } from "@/lib/security/encryption";
import { log } from "@/lib/logging";
import { validateProviderUrl } from "@/lib/security/ssrf";
import { makeAgnesAdapter } from "./adapters/agnes";
import { makeOpenAICompatibleAdapter } from "./adapters/openai-compatible-adapter";
import { AppError, appError, isAppError, toAppError } from "@/lib/errors";

// ─── Provider instantiation ─────────────────────────────────────────────────

/** Failures that affect every model of a provider: trying a fallback is pointless. */
const PROVIDER_WIDE_FAILURES = new Set([
  "AI_KEY_MISSING",
  "AI_KEY_INVALID",
  "AI_INSUFFICIENT_CREDITS",
  "ENCRYPTION_KEY_MISSING",
  "ENCRYPTION_KEY_INVALID",
  "AI_PROVIDER_UNAVAILABLE",
  "AI_PROVIDER_TIMEOUT",
  "AI_RATE_LIMITED",
]);

/** Failures caused by the request itself or by our configuration: do not mark the model unhealthy. */
const NOT_A_HEALTH_SIGNAL = new Set([
  "AI_CONTEXT_WINDOW_EXCEEDED",
  "AI_CONTENT_FILTERED",
  "AI_PROMPT_REJECTED",
  "AI_KEY_MISSING",
  "AI_KEY_INVALID",
  "AI_INSUFFICIENT_CREDITS",
  "ENCRYPTION_KEY_MISSING",
  "ENCRYPTION_KEY_INVALID",
  "AI_MODEL_DISABLED",
  "AI_PROVIDER_DISABLED",
  "AI_NOT_CONFIGURED",
  "AI_TASK_UNSUPPORTED",
]);

function resolveApiKey(providerRow: { name: string; apiKeyEncrypted: string | null }): string | null {
  const stored = providerRow.apiKeyEncrypted;
  if (!stored) return null; // genuinely no key configured
  if (!isEncryptionEnabled()) {
    throw appError("ENCRYPTION_KEY_MISSING", {
      message: `The API key for the AI provider "${providerRow.name}" is stored encrypted, but AI_CONFIG_ENCRYPTION_KEY is not configured, so the key cannot be read.`,
      meta: { aiProvider: providerRow.name, envMissing: ["AI_CONFIG_ENCRYPTION_KEY"] },
    });
  }
  const apiKey = decryptSecret(stored);
  if (!apiKey) {
    throw appError("ENCRYPTION_KEY_INVALID", {
      message: `The API key for the AI provider "${providerRow.name}" could not be decrypted. AI_CONFIG_ENCRYPTION_KEY does not match the key that was used to encrypt it, or the stored value is corrupted.`,
      meta: { aiProvider: providerRow.name, envInvalid: ["AI_CONFIG_ENCRYPTION_KEY"] },
    });
  }
  return apiKey;
}

export function buildAdapter(providerRow: { id: string; name: string; adapterType: string; baseUrl: string; apiKeyEncrypted: string | null; timeoutMs?: number | null; maxRetries?: number | null }): AIProvider {
  const check = validateProviderUrl(providerRow.baseUrl, { allowLocalHttp: providerRow.baseUrl.startsWith("http://localhost") || providerRow.baseUrl.startsWith("http://127.0.0.1") });
  if (!check.ok) {
    throw appError("AI_PROVIDER_UNAVAILABLE", {
      message: `The AI provider "${providerRow.name}" cannot be used because its base URL is not allowed: ${check.reason}.`,
      action: "An administrator must correct the provider base URL in Admin → AI Providers.",
      meta: { aiProvider: providerRow.name, aiBaseUrl: providerRow.baseUrl, urlValidationReason: check.reason },
    });
  }
  const apiKey = resolveApiKey(providerRow);
  const common = {
    id: providerRow.id,
    apiKey,
    timeoutMs: providerRow.timeoutMs ?? 60_000,
    maxRetries: providerRow.maxRetries ?? 2,
  };
  switch (providerRow.adapterType) {
    case "agnes":
      return makeAgnesAdapter({ ...common, name: providerRow.name, baseUrl: providerRow.baseUrl });
    case "openai-compatible":
    case "huggingface":
    case "anthropic-compatible":
      return makeOpenAICompatibleAdapter({ ...common, name: providerRow.name, baseUrl: providerRow.baseUrl });
    default:
      throw appError("AI_NOT_CONFIGURED", {
        message: `The AI provider "${providerRow.name}" uses the unsupported adapter type "${providerRow.adapterType}".`,
        action: "An administrator must select a supported adapter type in Admin → AI Providers.",
        meta: { aiProvider: providerRow.name, adapterType: providerRow.adapterType },
      });
  }
}

export async function getProviderById(id: string): Promise<any | null> {
  const db = await getDb();
  const rows = await db.select().from(aiProviders).where(eq(aiProviders.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function getModelById(id: string): Promise<any | null> {
  const db = await getDb();
  const rows = await db.select().from(aiModels).where(eq(aiModels.id, id)).limit(1);
  return rows[0] ?? null;
}

// ─── Capability registry ─────────────────────────────────────────────────────

export async function getModelTasks(modelId: string): Promise<AITask[]> {
  const db = await getDb();
  const rows = await db.select().from(aiModelCapabilities).where(and(eq(aiModelCapabilities.modelId, modelId), eq(aiModelCapabilities.supported, true)));
  return rows.map((r: any) => r.task as AITask);
}

export async function modelSupportsTask(modelId: string, task: AITask): Promise<boolean> {
  const tasks = await getModelTasks(modelId);
  return tasks.includes(task);
}

// ─── Versioned config snapshot ────────────────────────────────────────────────

export async function getConfigVersion(): Promise<number> {
  const db = await getDb();
  const rows = await db.select().from(adminSettings).where(eq(adminSettings.key, "ai_config_version")).limit(1);
  const v = rows[0]?.value?.version;
  if (typeof v === "number") return v;
  return 1;
}

export async function bumpConfigVersion(changedBy: string | null, note: string): Promise<number> {
  const db = await getDb();
  const current = await getConfigVersion();
  const next = current + 1;
  await db.insert(adminSettings)
    .values({ key: "ai_config_version", value: { version: next, changedBy, note, changedAt: new Date().toISOString() } })
    .onConflictDoUpdate({ target: adminSettings.key, set: { value: { version: next, changedBy, note, changedAt: new Date().toISOString() }, updatedAt: new Date() } });
  await db.insert(aiModelConfigVersions).values({
    id: crypto.randomUUID(),
    scope: "global",
    providerId: null,
    modelId: null,
    config: { version: next, changedBy, note, changedAt: new Date().toISOString() },
    version: next,
    changedBy,
    note,
  });
  return next;
}

// ─── Health tracking ─────────────────────────────────────────────────────────

const HEALTH_CACHE_MS = 60_000;
const healthCache = new Map<string, { healthy: boolean; at: number; error?: string }>();

export async function recordHealth(modelId: string, providerId: string, healthy: boolean, latencyMs?: number, error?: string) {
  try {
    const db = await getDb();
    await db.insert(aiModelHealth).values({
      id: crypto.randomUUID(),
      modelId,
      providerId,
      healthy,
      latencyMs: latencyMs ?? null,
      errorMessage: error?.slice(0, 500) ?? null,
    });
    const provider = await getProviderById(providerId);
    if (provider) {
      await db.update(aiProviders).set({
        healthStatus: healthy ? "healthy" : "unhealthy",
        lastHealthCheckedAt: new Date(),
      }).where(eq(aiProviders.id, providerId));
    }
    healthCache.set(modelId, { healthy, at: Date.now(), error });
  } catch (err) {
    // Health bookkeeping must never fail a generation request.
    log.warn("could not record AI model health", { modelId, providerId, healthy, err: String(err) });
  }
}

export async function isProviderHealthy(providerId: string, modelId?: string): Promise<{ healthy: boolean; error?: string }> {
  if (modelId) {
    const cached = healthCache.get(modelId);
    if (cached && Date.now() - cached.at < HEALTH_CACHE_MS) return { healthy: cached.healthy, error: cached.error };
  }
  const provider = await getProviderById(providerId);
  if (!provider) return { healthy: false, error: "Provider not found" };
  if (!provider.isEnabled) return { healthy: false, error: "Provider disabled" };
  // unhealthy-ish: only trust the fresh recorded health; do not call out on every request
  const db = await getDb();
  const rows = await db.select().from(aiModelHealth).where(eq(aiModelHealth.modelId, modelId ?? ("00000000-0000-0000-0000-000000000000"))).orderBy(desc(aiModelHealth.checkedAt)).limit(1);
  const row = rows[0];
  if (modelId && !row) {
    // no recorded health — allow attempt (the first real request will record it)
    return { healthy: true };
  }
  if (row) return { healthy: row.healthy, error: row.errorMessage ?? undefined };
  // no modelId — trust enabled flag (adapter will fail loudly on actual errors)
  return { healthy: true };
}

// ─── Usage recording ─────────────────────────────────────────────────────────

export async function recordUsage(input: { modelId: string; providerId: string; task?: AITask | string; tokensIn?: number; tokensOut?: number; latencyMs?: number; costEstimated?: number }) {
  try {
    const db = await getDb();
    await db.insert(aiModelUsage).values({
      id: crypto.randomUUID(),
      modelId: input.modelId,
      providerId: input.providerId,
      task: input.task ?? null,
      tokensIn: input.tokensIn ?? 0,
      tokensOut: input.tokensOut ?? 0,
      costEstimated: input.costEstimated ?? 0,
      latencyMs: input.latencyMs ?? null,
    });
  } catch (err) {
    log.warn("Failed to record usage", { err: String(err) });
  }
}

// ─── Router ──────────────────────────────────────────────────────────────────

export interface RoutedResult<T> {
  result: T;
  model: string;
  modelId: string;
  providerId: string;
  providerName: string;
  configVersion: number;
  usage?: { tokensIn?: number; tokensOut?: number; latencyMs?: number; costEstimated?: number };
}

/** @deprecated Use AppError. Kept so existing imports keep working. */
export class RouterError extends AppError {
  constructor(message: string, code: string, status = 400) {
    super({ code, message, status: undefined, meta: { legacyStatus: status } });
    this.name = "RouterError";
  }
}

export interface RouteRequest {
  task: AITask;
  modelId?: string; // pin to a specific model (admin/testing); otherwise assignment decides
  dataPrivacy?: "private" | "public";
  adminOverrides?: boolean; // admins may temporarily use un-assigned models
}

interface Attempt {
  modelId: string;
  model: string | null;
  provider: string | null;
  code: string;
  message: string;
  referenceId: string;
  retryable: boolean;
}

async function resolveAssignment(task: AITask, modelId?: string): Promise<{ modelId: string; fallbackIds: string[]; configVersion: number }> {
  const db = await getDb();
  const assignmentRows = await db.select().from(aiModelAssignments).where(and(eq(aiModelAssignments.task, task), eq(aiModelAssignments.isEnabled, true))).limit(1);
  const assignment = assignmentRows[0];
  if (!assignment && !modelId) {
    throw appError("AI_NOT_CONFIGURED", {
      message: `AI generation is unavailable because no AI model is assigned to the ${task} task.`,
      action: `An administrator must assign a model to the ${task} task in Admin → AI Assignments.`,
      meta: { aiTask: task },
    });
  }
  const configVersion = await getConfigVersion();
  const assigned = assignment?.modelId ?? modelId!;
  const finalId = modelId ?? assigned;
  const fallbacks = (assignment?.fallbackModelIds ?? []).filter((id: string) => id && id !== finalId);
  return { modelId: finalId, fallbackIds: fallbacks, configVersion };
}

async function assertModelReady(modelId: string, task: AITask): Promise<{ model: any; provider: any }> {
  const model = await getModelById(modelId);
  if (!model) {
    throw appError("AI_MODEL_NOT_FOUND", {
      message: `AI generation is unavailable because the model assigned to the ${task} task no longer exists (id ${modelId}).`,
      action: `An administrator must assign an existing model to the ${task} task in Admin → AI Assignments.`,
      meta: { aiTask: task, modelId },
    });
  }
  if (!model.enabled) {
    throw appError("AI_MODEL_DISABLED", {
      message: `AI generation is unavailable because the configured AI model "${model.name}" is disabled.`,
      action: "An administrator must enable the model in Admin → AI Models.",
      meta: { aiTask: task, modelId, aiModel: model.name },
    });
  }
  const provider = await getProviderById(model.providerId);
  if (!provider) {
    throw appError("AI_PROVIDER_NOT_FOUND", {
      message: `AI generation is unavailable because the provider for the model "${model.name}" no longer exists.`,
      action: "An administrator must re-create the provider or assign the model to another provider.",
      meta: { aiTask: task, modelId, aiModel: model.name, providerId: model.providerId },
    });
  }
  if (!provider.isEnabled) {
    throw appError("AI_PROVIDER_DISABLED", {
      message: `AI generation is unavailable because the AI provider "${provider.name}" is disabled.`,
      action: "An administrator must enable the provider in Admin → AI Providers.",
      meta: { aiTask: task, modelId, aiModel: model.name, aiProvider: provider.name },
    });
  }
  const tasks = await getModelTasks(modelId);
  if (!tasks.includes(task)) {
    throw appError("AI_TASK_UNSUPPORTED", {
      message: `The configured AI model "${model.name}" does not support the ${task} task.`,
      action: `An administrator must assign a model that supports ${task} in Admin → AI Assignments.`,
      meta: { aiTask: task, modelId, aiModel: model.name, supportedTasks: tasks },
    });
  }
  return { model, provider };
}

function attemptFrom(err: AppError, model: any | null, provider: any | null): Attempt {
  return {
    modelId: model?.id ?? "",
    model: model?.modelId ?? model?.name ?? null,
    provider: provider?.name ?? (err.meta.aiProvider as string | undefined) ?? null,
    code: err.code,
    message: err.message,
    referenceId: err.referenceId,
    retryable: err.retryable,
  };
}

/**
 * Turn the collected failures into the error the caller sees. When every candidate
 * failed for the same reason, that reason is the error (it is the actual cause) and the
 * original error object is preserved so its message, action and status survive.
 */
function finalError(failures: Array<{ err: AppError; attempt: Attempt }>, task: AITask): AppError {
  if (failures.length === 0) {
    return appError("AI_ALL_MODELS_FAILED", { meta: { aiTask: task, attempts: [] } });
  }
  const attempts = failures.map((f) => f.attempt);
  const publicAttempts = attempts.map(({ modelId, model, provider, code, message, referenceId }) => ({ modelId, model, provider, code, message, referenceId }));
  const codes = new Set(attempts.map((a) => a.code));
  const primary = failures[0].err;
  const meta = { aiTask: task, attempts };

  if (codes.size === 1) {
    // Same cause for every model: surface it directly, with the list of attempts.
    return primary.withDetails({ task, attempts: publicAttempts }).withMeta(meta);
  }
  const summary = attempts.map((a) => `${a.model ?? "unknown model"}: ${a.message}`).join(" | ");
  return appError("AI_ALL_MODELS_FAILED", {
    message: `Every AI model configured for the ${task} task failed, so no content was generated. ${summary}`,
    details: { task, attempts: publicAttempts },
    meta,
  });
}

/** Run `attempt` against each candidate until one succeeds. */
async function runWithFallback<T>(
  task: AITask,
  resolved: { modelId: string; fallbackIds: string[] },
  attempt: (model: any, provider: any) => Promise<T>,
  opts: { useSameProviderFilter?: boolean } = {}
): Promise<T> {
  const candidates = opts.useSameProviderFilter === false
    ? [resolved.modelId, ...resolved.fallbackIds]
    : await sameProviderCandidates(resolved.modelId, resolved.fallbackIds);
  const failures: Array<{ err: AppError; attempt: Attempt }> = [];

  for (const candidateId of candidates) {
    let model: any = null;
    let provider: any = null;
    try {
      const ready = await assertModelReady(candidateId, task);
      model = ready.model;
      provider = ready.provider;
      return await attempt(model, provider);
    } catch (err) {
      const appErr: AppError = isAppError(err) ? err : toAppError(err, { operation: `${task} generation`, provider: provider?.name, model: model?.modelId, task });
      failures.push({ err: appErr, attempt: attemptFrom(appErr, model, provider) });
      log.warn("AI model attempt failed", {
        task,
        modelId: candidateId,
        model: model?.modelId ?? null,
        provider: provider?.name ?? null,
        code: appErr.code,
        referenceId: appErr.referenceId,
        retryable: appErr.retryable,
      });
      // Record health only for failures that actually indicate an unhealthy model.
      if (model && provider && !NOT_A_HEALTH_SIGNAL.has(appErr.code)) {
        await recordHealth(model.id, provider.id, false, undefined, `${appErr.code}: ${appErr.message}`);
      }
      if (PROVIDER_WIDE_FAILURES.has(appErr.code)) break; // a fallback model would fail identically
      continue;
    }
  }
  throw finalError(failures, task);
}

/** Execute a text generation through the configured model with fallback. */
export async function executeText(task: AITask, request: GenerationRequest, opts: { dataPrivacy?: "private" | "public"; modelId?: string } = {}): Promise<RoutedResult<GenerationResult> & { usage: { tokensIn?: number; tokensOut?: number } }> {
  const resolved = await resolveAssignment(task, opts.modelId);
  const configVersion = resolved.configVersion;

  return runWithFallback(task, resolved, async (model, provider) => {
    const adapter = buildAdapter(provider);
    const providerHealthy = await isProviderHealthy(provider.id, model.id);
    if (!providerHealthy.healthy) {
      throw appError("AI_PROVIDER_UNAVAILABLE", {
        message: `The AI model "${model.name}" is currently marked unhealthy (${providerHealthy.error ?? "the last health check failed"}), so it was not used.`,
        action: "Wait for the provider to recover, or ask an administrator to run a health check in Admin → AI Providers.",
        retryable: true,
        meta: { aiTask: task, aiModel: model.modelId, aiProvider: provider.name, lastHealthError: providerHealthy.error ?? null },
      });
    }
    const started = Date.now();
    const result = await adapter.generateText({ ...request, model: model.modelId, task });
    const latencyMs = Date.now() - started;
    const cost = estimateCost(model, result.tokensIn, result.tokensOut);
    await recordUsage({ modelId: model.id, providerId: provider.id, task, tokensIn: result.tokensIn, tokensOut: result.tokensOut, latencyMs, costEstimated: cost });
    await recordHealth(model.id, provider.id, true, latencyMs);
    return {
      result,
      model: model.modelId,
      modelId: model.id,
      providerId: provider.id,
      providerName: provider.name,
      configVersion,
      usage: { tokensIn: result.tokensIn, tokensOut: result.tokensOut, latencyMs, costEstimated: cost },
    };
  });
}

/** Execute a structured generation. Falls back to prompt-engineering parse. */
export async function executeStructured<T>(task: AITask, request: GenerationRequest & { schemaDescription?: string }, opts: { dataPrivacy?: "private" | "public"; modelId?: string } = {}): Promise<{ data: T; raw?: unknown; providerName: string; model: string; configVersion: number }> {
  const resolved = await resolveAssignment(task, opts.modelId);
  const configVersion = resolved.configVersion;

  return runWithFallback(task, resolved, async (model, provider) => {
    const adapter = buildAdapter(provider);
    const providerHealthy = await isProviderHealthy(provider.id, model.id);
    if (!providerHealthy.healthy) {
      throw appError("AI_PROVIDER_UNAVAILABLE", {
        message: `The AI model "${model.name}" is currently marked unhealthy (${providerHealthy.error ?? "the last health check failed"}), so it was not used.`,
        retryable: true,
        meta: { aiTask: task, aiModel: model.modelId, aiProvider: provider.name, lastHealthError: providerHealthy.error ?? null },
      });
    }
    const started = Date.now();
    const out = await adapter.generateStructured<T>({ ...request, model: model.modelId, task });
    const latencyMs = Date.now() - started;
    await recordHealth(model.id, provider.id, true, latencyMs);
    await recordUsage({ modelId: model.id, providerId: provider.id, task, tokensIn: 0, tokensOut: 0, latencyMs });
    return { ...out, providerName: provider.name, model: model.modelId, configVersion };
  }, { useSameProviderFilter: false });
}

/** Execute humanization. */
export async function executeHumanize(task: AITask, request: HumanizationRequest, opts: { dataPrivacy?: "private" | "public"; modelId?: string } = {}) {
  const resolved = await resolveAssignment(task, opts.modelId);
  const configVersion = resolved.configVersion;

  return runWithFallback(task, resolved, async (model, provider) => {
    const adapter = buildAdapter(provider);
    const providerHealthy = await isProviderHealthy(provider.id, model.id);
    if (!providerHealthy.healthy) {
      throw appError("AI_PROVIDER_UNAVAILABLE", {
        message: `The AI model "${model.name}" is currently marked unhealthy (${providerHealthy.error ?? "the last health check failed"}), so it was not used.`,
        retryable: true,
        meta: { aiTask: task, aiModel: model.modelId, aiProvider: provider.name, lastHealthError: providerHealthy.error ?? null },
      });
    }
    const started = Date.now();
    const result = await adapter.humanizeText({ ...request, model: model.modelId } as any);
    const latencyMs = Date.now() - started;
    await recordHealth(model.id, provider.id, true, latencyMs);
    await recordUsage({ modelId: model.id, providerId: provider.id, task, tokensIn: result.usage?.tokensIn, tokensOut: result.usage?.tokensOut, latencyMs, costEstimated: estimateCost(model, result.usage?.tokensIn, result.usage?.tokensOut) });
    return { result, model: model.modelId, modelId: model.id, providerId: provider.id, providerName: provider.name, configVersion };
  });
}

/** Execute image generation (only when the model supports images). */
export async function executeImage(task: "IMAGE_GENERATION", request: ImageGenerationRequest, opts: { modelId?: string } = {}) {
  const resolved = await resolveAssignment(task, opts.modelId);
  const configVersion = resolved.configVersion;

  return runWithFallback(task, resolved, async (model, provider) => {
    if (!model.supportsImages) {
      throw appError("AI_IMAGE_NOT_SUPPORTED", {
        message: `The AI model "${model.name}" does not support image generation.`,
        action: "An administrator must assign an image-capable model to the IMAGE_GENERATION task.",
        meta: { aiTask: task, aiModel: model.modelId, aiProvider: provider.name },
      });
    }
    const adapter = buildAdapter(provider);
    if (!adapter.generateImage) {
      throw appError("AI_IMAGE_NOT_SUPPORTED", {
        message: `The AI provider "${provider.name}" has no image-generation capability.`,
        action: "An administrator must assign an image-capable provider and model to the IMAGE_GENERATION task.",
        meta: { aiTask: task, aiModel: model.modelId, aiProvider: provider.name },
      });
    }
    const started = Date.now();
    const result = await adapter.generateImage({ ...request, model: model.modelId });
    const latencyMs = Date.now() - started;
    await recordHealth(model.id, provider.id, true, latencyMs);
    return { result, model: model.modelId, modelId: model.id, providerId: provider.id, providerName: provider.name, configVersion };
  });
}

/** Streaming variant — yields chunks from the first healthy configured model. */
export async function executeStreamText(task: AITask, request: GenerationRequest, opts: { dataPrivacy?: "private" | "public"; modelId?: string } = {}): Promise<{ model: string; providerId: string; providerName: string; chunks: AsyncIterable<StreamChunk> }> {
  const resolved = await resolveAssignment(task, opts.modelId);

  return runWithFallback(task, resolved, async (model, provider) => {
    if (!model.supportsStreaming) {
      throw appError("AI_STREAMING_NOT_SUPPORTED", {
        message: `The AI model "${model.name}" does not support streaming responses.`,
        action: `An administrator must assign a streaming-capable model to the ${task} task.`,
        meta: { aiTask: task, aiModel: model.modelId, aiProvider: provider.name },
      });
    }
    const adapter = buildAdapter(provider);
    if (!adapter.streamText) {
      throw appError("AI_STREAMING_NOT_SUPPORTED", {
        message: `The AI provider "${provider.name}" has no streaming support.`,
        action: `An administrator must assign a streaming-capable provider and model to the ${task} task.`,
        meta: { aiTask: task, aiModel: model.modelId, aiProvider: provider.name },
      });
    }
    return { model: model.modelId, providerId: provider.id, providerName: provider.name, chunks: adapter.streamText({ ...request, model: model.modelId, task }) };
  });
}

/** Filter fallback list to same-provider candidates only — private manuscripts must never
 *  silently move to a different provider (no cross-provider fallback by default). */
async function sameProviderCandidates(firstId: string, fallbackIds: string[]): Promise<string[]> {
  const firstModel = await getModelById(firstId);
  if (!firstModel) return [firstId];
  const firstProvider = firstModel.providerId;
  const out = [firstId];
  for (const fid of fallbackIds) {
    try {
      const m = await getModelById(fid);
      if (m && m.providerId === firstProvider) out.push(fid);
    } catch { /* skip */ }
  }
  return out;
}

function estimateCost(model: { costPer1kInput: number | null; costPer1kOutput: number | null }, tokensIn?: number, tokensOut?: number) {
  const inC = tokensIn ?? 0;
  const outC = tokensOut ?? 0;
  return (inC / 1000) * (model.costPer1kInput ?? 0) + (outC / 1000) * (model.costPer1kOutput ?? 0);
}
