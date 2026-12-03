/**
 * AI provider error classification.
 *
 * AI failures are a core product concern: "the provider rate-limited us", "the API key
 * is invalid", "the account has no credits" and "the model does not exist" must never
 * collapse into a generic 500. This module turns provider HTTP responses and transport
 * failures into precise, actionable AppErrors.
 *
 * The provider's raw response body is never returned to clients; it is attached as
 * server-only metadata (truncated and redacted by the logger).
 */
import { AppError, isAppError } from "../app-error";
import type { ErrorCode } from "../catalog";

export interface AIErrorContext {
  provider?: string;
  model?: string;
  task?: string;
  /** Short description of the operation, e.g. "chapter generation". */
  operation?: string;
  baseUrl?: string;
}

const MAX_PROVIDER_BODY = 1000;

const CREDITS_RE = /insufficient[_\s-]?(quota|credit|balance)|exceeded your current quota|quota exceeded|billing|credit balance|payment required|add (funds|credits)|no credits/i;
const CONTEXT_RE = /context[_\s-]?(length|window)|maximum context|too many tokens|reduce the length|token limit|input is too long|prompt is too long|exceeds the maximum|maximum number of tokens/i;
const MODEL_RE = /model[_\s-]?not[_\s-]?found|model_not_supported|no such model|unknown model|invalid model|unsupported model|model .* does not exist|does not exist.*model|not a valid model/i;
const FILTER_RE = /content[_\s-]?filter|content_policy|safety|moderation|flagged|usage policies|violat(es|ed) .*polic/i;
const AUTH_RE = /invalid[_\s-]?api[_\s-]?key|incorrect api key|authentication|unauthorized|invalid token|invalid authorization|missing api key|api key not valid/i;

interface ParsedProviderBody {
  message: string;
  code: string;
  type: string;
  raw: string;
}

export function parseProviderBody(body: string | undefined | null): ParsedProviderBody {
  const raw = typeof body === "string" ? body.slice(0, MAX_PROVIDER_BODY) : "";
  if (!raw) return { message: "", code: "", type: "", raw: "" };
  try {
    const json = JSON.parse(raw) as Record<string, any>;
    const err = json?.error ?? json;
    const message = typeof err === "string" ? err : typeof err?.message === "string" ? err.message : typeof json?.message === "string" ? json.message : "";
    const code = typeof err?.code === "string" || typeof err?.code === "number" ? String(err.code) : typeof json?.code === "string" ? json.code : "";
    const type = typeof err?.type === "string" ? err.type : typeof json?.type === "string" ? json.type : "";
    return { message, code, type, raw };
  } catch {
    return { message: raw, code: "", type: "", raw };
  }
}

function providerLabel(ctx: AIErrorContext): string {
  return ctx.provider ? `The AI provider (${ctx.provider})` : "The AI provider";
}

function modelLabel(ctx: AIErrorContext): string {
  return ctx.model ? `"${ctx.model}"` : "the configured AI model";
}

function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, Math.round((date - Date.now()) / 1000));
  return undefined;
}

function baseMeta(ctx: AIErrorContext, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aiProvider: ctx.provider ?? null,
    aiModel: ctx.model ?? null,
    aiTask: ctx.task ?? null,
    aiOperation: ctx.operation ?? null,
    aiBaseUrl: ctx.baseUrl ?? null,
    ...extra,
  };
}

/** Classify a non-2xx response from an OpenAI-compatible provider. */
export function classifyProviderHttpError(input: {
  status: number;
  body?: string;
  retryAfter?: string | null;
  provider?: string;
  model?: string;
  task?: string;
  operation?: string;
  baseUrl?: string;
}): AppError {
  const ctx: AIErrorContext = { provider: input.provider, model: input.model, task: input.task, operation: input.operation, baseUrl: input.baseUrl };
  const parsed = parseProviderBody(input.body);
  const text = `${parsed.message} ${parsed.code} ${parsed.type} ${parsed.raw}`.slice(0, MAX_PROVIDER_BODY);
  const status = input.status;
  const provider = providerLabel(ctx);
  const meta = baseMeta(ctx, {
    providerStatus: status,
    providerErrorCode: parsed.code || null,
    providerErrorType: parsed.type || null,
    providerMessage: parsed.message || null,
    providerBody: parsed.raw || null,
  });

  let code: ErrorCode;
  let message: string;
  let action: string | undefined;
  let retryable = false;
  let details: Record<string, unknown> | undefined;

  const isCredits = CREDITS_RE.test(text);
  const isContext = CONTEXT_RE.test(text);
  const isModel = MODEL_RE.test(text);
  const isFilter = FILTER_RE.test(text);

  if (status === 401 || (status === 403 && !isCredits && !isModel)) {
    code = "AI_KEY_INVALID";
    message = `${provider} rejected the configured API key, so no content was generated.`;
    action = `An administrator must replace the API key for ${ctx.provider ?? "the provider"} in Admin → AI Providers.`;
  } else if (status === 402 || isCredits) {
    code = "AI_INSUFFICIENT_CREDITS";
    message = "The AI provider rejected this request because the account has insufficient credits. Check your provider billing balance.";
    action = `Add credit to the ${ctx.provider ?? "AI provider"} account, then try again.`;
  } else if (status === 429) {
    code = "AI_RATE_LIMITED";
    message = "The AI provider is temporarily rate-limiting requests. Please wait before generating another story.";
    const retryAfter = parseRetryAfter(input.retryAfter);
    if (retryAfter !== undefined) details = { retryAfterSeconds: retryAfter };
    action = retryAfter !== undefined ? `Wait about ${retryAfter} second${retryAfter === 1 ? "" : "s"} and try again.` : "Wait a minute and try again.";
    retryable = true;
  } else if (status === 404 && isModel) {
    code = "AI_MODEL_UNAVAILABLE";
    message = "The configured AI model is unavailable or unsupported. Verify the model identifier in your AI configuration.";
    action = `An administrator must correct the model identifier for ${modelLabel(ctx)} in Admin → AI Models.`;
  } else if (status === 404) {
    code = "AI_PROVIDER_UNAVAILABLE";
    message = `${provider} returned "not found" for the generation endpoint, so no content was generated.`;
    action = "An administrator must verify the provider base URL in Admin → AI Providers.";
  } else if (status === 408) {
    code = "AI_PROVIDER_TIMEOUT";
    message = "Story generation exceeded the allowed processing time. Your generation status has been recorded where possible. Check your generation history before retrying.";
    retryable = true;
  } else if (status === 413 || isContext) {
    code = "AI_CONTEXT_WINDOW_EXCEEDED";
    message = `The request is too long for the context window of ${modelLabel(ctx)}.`;
    action = "Shorten the text or ask an administrator to assign a model with a larger context window, then try again.";
  } else if (isModel) {
    code = "AI_MODEL_UNAVAILABLE";
    message = "The configured AI model is unavailable or unsupported. Verify the model identifier in your AI configuration.";
    action = `An administrator must correct the model identifier for ${modelLabel(ctx)} in Admin → AI Models.`;
  } else if (isFilter) {
    code = "AI_CONTENT_FILTERED";
    message = `${provider} blocked this request because of its content policy, so no content was generated.`;
    action = "Revise the text or prompt and try again.";
  } else if (status >= 400 && status < 500) {
    code = "AI_PROMPT_REJECTED";
    message = `${provider} rejected the request as invalid (HTTP ${status}), so no content was generated.`;
    action = "Review the request and try again. If the problem persists, an administrator should check the model configuration.";
  } else {
    code = "AI_PROVIDER_UNAVAILABLE";
    message = `${provider} is unavailable (HTTP ${status}), so no content was generated.`;
    action = "Wait a moment and try again. If the problem persists, check the provider's status page.";
    retryable = true;
  }

  return new AppError({ code, message, action, retryable, details, meta });
}

/** Classify a transport-level failure (timeout, DNS failure, refused connection, abort). */
export function classifyProviderTransportError(err: unknown, ctx: AIErrorContext = {}): AppError {
  const e = err as { name?: string; message?: string; code?: string; cause?: unknown } | null;
  const name = typeof e?.name === "string" ? e.name : "";
  const message = typeof e?.message === "string" ? e.message : String(err);
  const cause = (e?.cause ?? null) as { code?: string; message?: string } | null;
  const causeCode = typeof cause?.code === "string" ? cause.code : typeof e?.code === "string" ? e.code : "";
  const provider = providerLabel(ctx);

  const isAbort = name === "AbortError" || name === "TimeoutError" || causeCode === "ABORT_ERR" || /aborted|operation was aborted/i.test(message);
  if (isAbort) {
    return new AppError({
      code: "AI_PROVIDER_TIMEOUT",
      message: "Story generation exceeded the allowed processing time. Your generation status has been recorded where possible. Check your generation history before retrying.",
      action: "Check your generation history before starting a new generation.",
      retryable: true,
      meta: baseMeta(ctx, { transportError: true, internalMessage: message, causeCode: causeCode || null }),
      cause: err,
    });
  }

  let detail = "";
  if (causeCode === "ENOTFOUND" || causeCode === "EAI_AGAIN") detail = "the provider host name could not be resolved";
  else if (causeCode === "ECONNREFUSED") detail = "the provider refused the connection";
  else if (causeCode === "ECONNRESET") detail = "the connection was reset by the provider";
  else if (causeCode === "ETIMEDOUT" || causeCode === "UND_ERR_CONNECT_TIMEOUT") detail = "the connection to the provider timed out";
  else if (/fetch failed|network|ENOTFOUND|ECONNREFUSED|socket hang up|terminated/i.test(message)) detail = "the provider could not be reached over the network";

  return new AppError({
    code: "AI_PROVIDER_UNAVAILABLE",
    message: detail
      ? `${provider} could not be reached because ${detail}, so no content was generated.`
      : `${provider} could not be reached, so no content was generated.`,
    action: "Wait a moment and try again. If the problem persists, an administrator should verify the provider base URL and network access.",
    retryable: true,
    meta: baseMeta(ctx, { transportError: true, internalMessage: message, causeCode: causeCode || null }),
    cause: err,
  });
}

/** Classify an arbitrary error thrown while talking to an AI provider. */
export function classifyAIError(err: unknown, ctx: AIErrorContext = {}): AppError {
  if (isAppError(err)) return err.withMeta(baseMeta(ctx));

  const e = err as { name?: string; status?: number; body?: string; message?: string } | null;
  if (e && typeof e.status === "number") {
    return classifyProviderHttpError({ status: e.status, body: typeof e.body === "string" ? e.body : e.message, provider: ctx.provider, model: ctx.model, task: ctx.task, operation: ctx.operation, baseUrl: ctx.baseUrl });
  }
  return classifyProviderTransportError(err, ctx);
}
