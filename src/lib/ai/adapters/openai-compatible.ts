/**
 * Shared OpenAI-compatible transport for AI providers.
 * Used by Agnes (primary), OpenAI and Hugging Face (OpenAI-compatible host)
 * via different base URLs and model catalogs.
 *
 * No hardcoded models — the model id always comes from the configuration.
 *
 * Error handling: every failure is classified into an AppError with the precise
 * provider failure category (missing/invalid key, insufficient credits, rate limit,
 * provider outage, timeout, invalid model, context window exceeded, empty or malformed
 * response). The provider's raw response body is attached as server-only metadata and
 * is never returned to clients.
 */
import type { GenerationRequest, GenerationResult, StructuredGenerationRequest, StreamChunk, ImageGenerationRequest, ImageGenerationResult, ProviderHealth } from "@/shared/types";
import { validateProviderUrl } from "@/lib/security/ssrf";
import { log } from "@/lib/logging";
import { AppError, appError, classifyProviderHttpError, classifyProviderTransportError } from "@/lib/errors";

/**
 * @deprecated Kept for backwards compatibility. Provider failures are now AppErrors
 * produced by `@/lib/errors/classifiers/ai`.
 */
export class ProviderRequestError extends AppError {
  constructor(message: string, status?: number, body?: string) {
    super({ code: "AI_PROVIDER_ERROR", message, meta: { providerStatus: status ?? null, providerBody: body ?? null } });
    this.name = "ProviderRequestError";
  }
}

export interface OpenAICompatConfig {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string | null;
  timeoutMs?: number;
  maxRetries?: number;
  allowHttp?: boolean;
}

const MAX_BODY_LOG = 400;

function backoff(attempt: number, base: number, cap: number): number {
  return Math.min(base * Math.pow(2, attempt), cap);
}

export class OpenAICompatAdapter {
  id: string;
  name: string;
  protected baseUrl: string;
  protected apiKey: string | null;
  protected timeoutMs: number;
  protected maxRetries: number;

  constructor(config: OpenAICompatConfig) {
    const check = validateProviderUrl(config.baseUrl, { allowPrivate: process.env.NODE_ENV !== "production" && config.allowHttp === true, allowLocalHttp: config.allowHttp === true });
    if (!check.ok) {
      throw appError("AI_PROVIDER_UNAVAILABLE", {
        message: `The AI provider "${config.name}" cannot be used because its base URL is not allowed: ${check.reason}.`,
        action: "An administrator must correct the provider base URL in Admin → AI Providers.",
        retryable: false,
        meta: { aiProvider: config.name, aiBaseUrl: config.baseUrl, urlValidationReason: check.reason },
      });
    }
    this.id = config.id;
    this.name = config.name;
    this.baseUrl = check.normalized!;
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.maxRetries = config.maxRetries ?? 2;
  }

  protected context(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { aiProvider: this.name, aiBaseUrl: this.baseUrl, ...extra };
  }

  protected async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  protected authHeaders(): HeadersInit {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) headers["Authorization"] = `Bearer ${this.apiKey}`;
    return headers;
  }

  private async request<T>(path: string, body: unknown, opts?: { retries?: number; model?: string; task?: string }): Promise<T> {
    // No key means the provider will reject every call: fail before the network round-trip.
    if (!this.apiKey) {
      throw appError("AI_KEY_MISSING", {
        message: `Story generation is unavailable because the API key for the AI provider "${this.name}" is missing.`,
        action: `An administrator must add the API key for "${this.name}" in Admin → AI Providers.`,
        meta: this.context({ aiModel: opts?.model ?? null, aiTask: opts?.task ?? null }),
      });
    }

    const url = `${this.baseUrl}${path}`;
    const attempts = (opts?.retries ?? this.maxRetries) + 1;
    let lastErr: AppError | null = null;

    for (let i = 0; i < attempts; i++) {
      let res: Response;
      try {
        res = await this.fetchWithTimeout(url, {
          method: "POST",
          headers: this.authHeaders(),
          body: JSON.stringify(body),
        });
      } catch (err) {
        // Timeout, DNS failure, refused connection…
        const classified = classifyProviderTransportError(err, { provider: this.name, model: opts?.model, task: opts?.task, baseUrl: this.baseUrl });
        lastErr = classified;
        if (!classified.retryable || i === attempts - 1) throw classified;
        log.warn("AI provider request failed, retrying", { provider: this.name, model: opts?.model ?? null, code: classified.code, attempt: i + 1, attempts });
        await sleep(backoff(i, 500, 4000));
        continue;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const classified = classifyProviderHttpError({
          status: res.status,
          body: text,
          retryAfter: res.headers.get("retry-after"),
          provider: this.name,
          model: opts?.model,
          task: opts?.task,
          baseUrl: this.baseUrl,
        });
        lastErr = classified;
        // Only transient failures (rate limit, provider outage) are retried.
        if (!classified.retryable || i === attempts - 1) throw classified;
        log.warn("AI provider returned a retryable error", { provider: this.name, model: opts?.model ?? null, code: classified.code, providerStatus: res.status, attempt: i + 1, attempts });
        await sleep(backoff(i, 1000, 8000));
        continue;
      }

      try {
        return (await res.json()) as T;
      } catch (err) {
        throw appError("AI_MALFORMED_RESPONSE", {
          message: `The AI provider "${this.name}" returned a response that is not valid JSON, so the result could not be read.`,
          action: "Try again. If this keeps happening, verify the provider base URL and model in Admin → AI Providers.",
          meta: this.context({ aiModel: opts?.model ?? null, aiTask: opts?.task ?? null, internalMessage: err instanceof Error ? err.message : String(err) }),
          cause: err,
        });
      }
    }

    throw lastErr ?? appError("AI_PROVIDER_UNAVAILABLE", { meta: this.context({ aiModel: opts?.model ?? null }) });
  }

  async generateText(request: GenerationRequest): Promise<GenerationResult> {
    const model = request.model ?? "";
    if (!model) {
      throw appError("AI_MODEL_UNAVAILABLE", {
        message: "No AI model identifier was supplied for this request, so nothing could be generated.",
        action: "An administrator must assign a model to this task in Admin → AI Assignments.",
        meta: this.context({ aiTask: request.task ?? null }),
      });
    }
    const body: Record<string, unknown> = {
      model,
      messages: buildMessages(request),
      temperature: request.temperature ?? 0.7,
      max_tokens: request.maxTokens ?? 4096,
    };
    if (request.stop?.length) body.stop = request.stop;
    const started = Date.now();
    const data = await this.request<any>("/chat/completions", body, { model, task: request.task });
    const text = data?.choices?.[0]?.message?.content ?? "";
    const tokensIn = data?.usage?.prompt_tokens;
    const tokensOut = data?.usage?.completion_tokens;
    const finishReason = data?.choices?.[0]?.finish_reason ?? undefined;

    if (typeof text !== "string" || text.trim().length === 0) {
      // An empty completion is a failure, not a valid result: classify why.
      if (finishReason === "content_filter") {
        throw appError("AI_CONTENT_FILTERED", { meta: this.context({ aiModel: model, aiTask: request.task ?? null, finishReason }) });
      }
      if (finishReason === "length") {
        throw appError("AI_TOKEN_GENERATION_FAILED", {
          message: "The AI model reached its output limit before producing any content, so nothing was generated.",
          action: "Try again, or ask an administrator to raise the model's output limit.",
          meta: this.context({ aiModel: model, aiTask: request.task ?? null, finishReason, requestedMaxTokens: body.max_tokens }),
        });
      }
      throw appError("AI_EMPTY_RESPONSE", {
        message: `The AI provider "${this.name}" returned an empty response for this request, so no content was generated.`,
        action: "Try again. If this keeps happening, verify the model and provider configuration.",
        meta: this.context({ aiModel: model, aiTask: request.task ?? null, finishReason: finishReason ?? null, tokensIn: tokensIn ?? null, tokensOut: tokensOut ?? null }),
      });
    }

    return {
      text,
      model,
      providerId: this.id,
      providerName: this.name,
      tokensIn,
      tokensOut,
      finishReason,
      latencyMs: Date.now() - started,
      raw: data,
    };
  }

  async generateStructured<T>(request: StructuredGenerationRequest): Promise<{ data: T; raw?: unknown }> {
    // Try JSON mode first (supported by Agnes / most OpenAI-compatible providers)
    const model = request.model ?? "";
    if (!model) {
      throw appError("AI_MODEL_UNAVAILABLE", {
        message: "No AI model identifier was supplied for this request, so nothing could be generated.",
        action: "An administrator must assign a model to this task in Admin → AI Assignments.",
        meta: this.context({ aiTask: request.task ?? null }),
      });
    }
    const messages = buildMessages(request);
    const fallbackPrompt = [
      "You MUST respond with a single JSON object.",
      "Do not wrap it in markdown fences. Do not add any prose before or after.",
    ].join(" ");
    messages.push({ role: "system", content: `${fallbackPrompt} Schema description: ${request.schemaDescription ?? "unknown"}` });

    const started = Date.now();
    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: request.temperature ?? 0.3,
      max_tokens: request.maxTokens ?? 8192,
      response_format: { type: "json_object" },
    };
    let data: any;
    try {
      data = await this.request<any>("/chat/completions", body, { model, task: request.task });
    } catch (err) {
      // Some providers reject response_format — retry without it, then parse.
      if (err instanceof AppError && err.meta.providerStatus === 400) {
        log.warn("provider rejected response_format, retrying without it", { provider: this.name, model });
        delete body.response_format;
        data = await this.request<any>("/chat/completions", body, { model, task: request.task });
      } else {
        throw err;
      }
    }
    const text: string = data?.choices?.[0]?.message?.content ?? "";
    if (!text.trim()) {
      throw appError("AI_EMPTY_RESPONSE", {
        message: `The AI provider "${this.name}" returned an empty response, so no structured data was generated.`,
        action: "Try again. If this keeps happening, verify the model and provider configuration.",
        meta: this.context({ aiModel: model, aiTask: request.task ?? null, finishReason: data?.choices?.[0]?.finish_reason ?? null }),
      });
    }
    const parsed = parseJsonFromText(text);
    if (parsed === null) {
      throw appError("AI_MALFORMED_RESPONSE", {
        message: `The AI provider "${this.name}" returned content that is not valid JSON, so the structured result could not be read.`,
        action: "Try again. If this keeps happening, assign a model that supports structured (JSON) output to this task.",
        meta: this.context({ aiModel: model, aiTask: request.task ?? null, responsePreview: text.slice(0, 200) }),
      });
    }
    return {
      data: parsed as T,
      raw: { latencyMs: Date.now() - started, usage: data?.usage },
    };
  }

  async *streamText(request: GenerationRequest): AsyncIterable<StreamChunk> {
    const model = request.model ?? "";
    if (!model) {
      yield { type: "error", code: "AI_MODEL_UNAVAILABLE", error: "No AI model identifier was supplied for this request, so nothing could be generated." };
      return;
    }
    if (!this.apiKey) {
      yield { type: "error", code: "AI_KEY_MISSING", error: `Story generation is unavailable because the API key for the AI provider "${this.name}" is missing.` };
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { ...this.authHeaders(), Accept: "text/event-stream" },
        body: JSON.stringify({
          model,
          messages: buildMessages(request),
          temperature: request.temperature ?? 0.7,
          max_tokens: request.maxTokens ?? 4096,
          stream: true,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      const classified = classifyProviderTransportError(err, { provider: this.name, model, task: request.task, baseUrl: this.baseUrl });
      yield { type: "error", code: classified.code, referenceId: classified.referenceId, retryable: classified.retryable, error: classified.message };
      return;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      clearTimeout(timeout);
      const classified = classifyProviderHttpError({ status: res.status, body: text, retryAfter: res.headers.get("retry-after"), provider: this.name, model, task: request.task, baseUrl: this.baseUrl });
      yield { type: "error", code: classified.code, referenceId: classified.referenceId, retryable: classified.retryable, error: classified.message };
      return;
    }
    if (!res.body) {
      clearTimeout(timeout);
      const classified = appError("AI_STREAM_INTERRUPTED", {
        message: `The AI provider "${this.name}" accepted the request but returned no response stream.`,
        meta: this.context({ aiModel: model, aiTask: request.task ?? null }),
      });
      yield { type: "error", code: classified.code, referenceId: classified.referenceId, error: classified.message };
      return;
    }

    try {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let receivedText = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") {
            if (!receivedText) {
              const classified = appError("AI_EMPTY_RESPONSE", { meta: this.context({ aiModel: model, aiTask: request.task ?? null }) });
              yield { type: "error", code: classified.code, referenceId: classified.referenceId, error: classified.message };
              return;
            }
            yield { type: "done" };
            return;
          }
          try {
            const chunk = JSON.parse(payload);
            const delta = chunk?.choices?.[0]?.delta?.content;
            if (typeof delta === "string" && delta) {
              receivedText = true;
              yield { type: "text", text: delta };
            }
            // Providers may report a mid-stream failure as an error object.
            if (chunk?.error) {
              const classified = appError("AI_STREAM_INTERRUPTED", {
                message: `The AI provider "${this.name}" reported an error while streaming the response.`,
                meta: this.context({ aiModel: model, aiTask: request.task ?? null, providerMessage: String(chunk.error?.message ?? chunk.error).slice(0, 400) }),
              });
              yield { type: "error", code: classified.code, referenceId: classified.referenceId, retryable: true, error: classified.message };
              return;
            }
          } catch {
            // ignore keep-alive chunks
          }
        }
      }
      if (!receivedText) {
        const classified = appError("AI_EMPTY_RESPONSE", { meta: this.context({ aiModel: model, aiTask: request.task ?? null }) });
        yield { type: "error", code: classified.code, referenceId: classified.referenceId, error: classified.message };
        return;
      }
      yield { type: "done" };
    } catch (err) {
      // The stream was cut off mid-generation (timeout, network drop, provider restart).
      const aborted = err instanceof Error && err.name === "AbortError";
      const classified = appError("AI_STREAM_INTERRUPTED", {
        message: aborted
          ? "The AI response stream was interrupted because generation exceeded the allowed processing time."
          : "The AI response stream was interrupted before generation finished.",
        action: "Any text already received is shown. Try again to generate the rest.",
        retryable: true,
        meta: this.context({ aiModel: model, aiTask: request.task ?? null, internalMessage: err instanceof Error ? err.message : String(err) }),
        cause: err,
      });
      yield { type: "error", code: classified.code, referenceId: classified.referenceId, retryable: true, error: classified.message };
    } finally {
      clearTimeout(timeout);
    }
  }

  async generateImage(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
    const model = request.model ?? "";
    if (!model) {
      throw appError("AI_MODEL_UNAVAILABLE", {
        message: "No AI model identifier was supplied for image generation.",
        action: "An administrator must assign an image-capable model to the IMAGE_GENERATION task.",
        meta: this.context({ aiTask: "IMAGE_GENERATION" }),
      });
    }
    const body: Record<string, unknown> = {
      model,
      prompt: request.prompt,
      n: request.n ?? 1,
    };
    if (request.size) body.size = request.size;
    if (request.negativePrompt) body.negative_prompt = request.negativePrompt;
    const started = Date.now();
    const data = await this.request<any>("/images/generations", body, { model, task: "IMAGE_GENERATION" });
    const first = data?.data?.[0];
    const url = first?.url ?? first?.images?.[0]?.url;
    const b64 = first?.b64_json ?? first?.images?.[0]?.b64_json ?? first?.b64;
    if (typeof url !== "string" && typeof b64 !== "string") {
      throw appError("AI_IMAGE_GENERATION_FAILED", {
        message: `The AI provider "${this.name}" accepted the image request but returned no image data.`,
        action: "Try again. If this keeps happening, verify that the model supports image generation and that the requested size is supported.",
        meta: this.context({ aiModel: model, aiTask: "IMAGE_GENERATION", responseKeys: Object.keys(data ?? {}).slice(0, 20) }),
      });
    }
    return {
      url: typeof url === "string" ? url : undefined,
      base64: typeof b64 === "string" ? b64 : undefined,
      model,
      providerId: this.id,
      raw: { latencyMs: Date.now() - started, rawKeys: Object.keys(data ?? {}) },
    };
  }

  async humanizeText(request: import("@/shared/types").HumanizationRequest): Promise<import("@/shared/types").HumanizationResult> {
    // Humanization is modeled as a specialized generation call. The pipeline
    // layer produces the actual system prompt; the adapter just routes it.
    const prompt = buildHumanizationPrompt(request);
    const result = await this.generateText({ ...prompt.request, model: prompt.model ?? undefined, task: "HUMANIZATION" });
    return {
      text: result.text,
      mode: request.mode,
      intensity: request.intensity,
      usage: { tokensIn: result.tokensIn, tokensOut: result.tokensOut },
      model: result.model,
      providerId: result.providerId,
    };
  }

  async checkHealth(): Promise<ProviderHealth> {
    const started = Date.now();
    if (!this.apiKey) {
      return { healthy: false, latencyMs: 0, status: "unhealthy", code: "AI_KEY_MISSING", error: `No API key is configured for the provider "${this.name}".` };
    }
    try {
      // Minimal probe: most providers reject a tiny chat completion — that is a healthy signal.
      const res = await this.fetchWithTimeout(`${this.baseUrl}/models`, {
        method: "GET",
        headers: { ...this.authHeaders(), Accept: "application/json" },
      }).catch(() => null);
      if (res) {
        const lat = Date.now() - started;
        if (res.status === 401 || res.status === 403) {
          return { healthy: false, latencyMs: lat, status: "unhealthy", code: "AI_KEY_INVALID", error: `The provider rejected the API key (HTTP ${res.status}). Check the API key for "${this.name}".` };
        }
        if (res.status === 429) {
          return { healthy: false, latencyMs: lat, status: "degraded", code: "AI_RATE_LIMITED", error: "The provider is rate-limiting requests (HTTP 429)." };
        }
        if (res.ok) return { healthy: true, latencyMs: lat, status: "healthy" };
        if (res.status >= 500) {
          return { healthy: false, latencyMs: lat, status: "unhealthy", code: "AI_PROVIDER_UNAVAILABLE", error: `The provider returned HTTP ${res.status}.` };
        }
        return { healthy: false, latencyMs: lat, status: "degraded", code: "AI_PROVIDER_ERROR", error: `The provider health probe returned HTTP ${res.status}.` };
      }
      const classified = classifyProviderTransportError(new Error("fetch failed"), { provider: this.name, baseUrl: this.baseUrl });
      return { healthy: false, latencyMs: Date.now() - started, status: "unhealthy", code: classified.code, error: classified.message };
    } catch (err) {
      const classified = classifyProviderTransportError(err, { provider: this.name, baseUrl: this.baseUrl });
      return { healthy: false, latencyMs: Date.now() - started, status: "unhealthy", code: classified.code, error: classified.message };
    }
  }
}

function buildMessages(request: GenerationRequest): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [];
  if (request.system) messages.push({ role: "system", content: request.system });
  messages.push({ role: "user", content: request.prompt });
  return messages;
}

/** Parse a JSON object out of a model response, tolerating markdown fences. */
export function parseJsonFromText(text: string): any | null {
  if (!text) return null;
  let trimmed = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/m.exec(trimmed);
  if (fence) trimmed = fence[1].trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) {
    trimmed = trimmed.slice(start, end + 1);
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      // retry with repaired trailing commas
      const repaired = trimmed.replace(/,\s*([}\]])/g, "$1");
      return JSON.parse(repaired);
    } catch {
      return null;
    }
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Compose a humanization system prompt from the request.
 * The actual multi-stage pipeline (analysis → plan → rewrite → verify) lives in the
 * pipeline layer; this is the single-call fallback used when streaming is not required.
 */
export function buildHumanizationPrompt(request: import("@/shared/types").HumanizationRequest) {
  const modeGuide: Record<string, string> = {
    natural: "Rewrite in a natural, conversational voice. Keep the meaning and facts exactly as given.",
    emotional: "Rewrite with emotional resonance. Keep the meaning, facts, characters and plot intact.",
    literary: "Rewrite with literary elegance and imagery. Preserve all facts and meaning.",
    conversational: "Rewrite in a relaxed, natural, spoken-like voice. Keep facts identical.",
    cinematic: "Rewrite with vivid scene-setting, sensory detail and forward-moving tension. Preserve facts.",
    simple: "Rewrite in plain, clear, simple language. Keep every fact and named entity.",
    professional: "Rewrite in polished, formal professional prose. Preserve meaning and facts.",
    "deep-rewrite": "Substantively rewrite — vary rhythm, structure and expression — while preserving every fact, character name, relationship, timeline and intent.",
  };
  const intensityGuide: Record<string, string> = {
    light: "Light: fix awkward phrasing only; retain the original structure.",
    balanced: "Balanced: improve flow, readability, sentence variety and expression.",
    deep: "Deep: substantially revise while preserving meaning and facts.",
  };
  const preservation = (request.preservation ?? []).length
    ? `\n\nPRESERVE EXACTLY (verbatim): ${request.preservation!.join(" | ")}`
    : "\n\nPRESERVE: character names, place names, relationships, events, timeline, numbers, negation, key story facts and narrative perspective.";

  const ctxLines = request.context
    ? Object.entries(request.context).filter(([, v]) => v).map(([k, v]) => `- ${k}: ${Array.isArray(v) ? v.join(", ") : v}`).join("\n")
    : "";

  const system = [
    "You are a professional literary editor. You humanise and rewrite text without changing any factual content.",
    "Never insert errors, quirks or stylistic gimmicks. Never add facts. Never invent events.",
    "Keep the original meaning and author intent intact. Surgical changes only.",
    modeGuide[request.mode] ?? modeGuide.natural,
    intensityGuide[request.intensity] ?? intensityGuide.balanced,
    preservation,
    ctxLines ? `CONTEXT:\n${ctxLines}` : "",
    "Output ONLY the rewritten text. No commentary, no labels, no markdown.",
  ].filter(Boolean).join("\n");

  return {
    request: {
      system,
      prompt: request.text,
      maxTokens: Math.max(2048, Math.ceil(request.text.length / 2.5)),
      temperature: request.intensity === "light" ? 0.3 : request.intensity === "deep" ? 0.8 : 0.6,
    } as GenerationRequest,
    model: undefined as string | undefined,
  };
}
