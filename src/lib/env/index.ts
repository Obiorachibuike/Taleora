/**
 * Environment variable registry, validation and diagnostics.
 *
 * Every environment variable the application depends on is declared here with the
 * service it belongs to, whether it is required, whether it is secret, and how to
 * validate it. When something is missing or invalid the error names the exact
 * variable and the feature it affects — never a generic "configuration error".
 *
 * Security: values are never logged or returned by the diagnostics helpers. Only the
 * variable name, whether it is set, and the reason it is invalid are exposed.
 */
import { AppError } from "@/lib/errors";

export type EnvService =
  | "core"
  | "database"
  | "auth"
  | "app"
  | "ai"
  | "storage"
  | "email"
  | "payments"
  | "worker"
  | "observability"
  | "dev";

/**
 * - `required`    — must always be set
 * - `production`  — required when NODE_ENV=production (optional in local dev / tests)
 * - `conditional` — required when a related variable is set (see `requiredWith`)
 * - `optional`    — genuinely optional; its absence must not break other features
 */
export type EnvRequirement = "required" | "production" | "conditional" | "optional";

export interface EnvVarSpec {
  name: string;
  service: EnvService;
  requirement: EnvRequirement;
  secret: boolean;
  /** What stops working when this variable is missing or invalid. */
  feature: string;
  description: string;
  validate?: (value: string) => string | null;
  /** When any of these variables is set, this one becomes required. */
  requiredWith?: string[];
  /** Where the variable is read in the codebase. */
  usedBy: string[];
  /** Declared in .env.example but not read by any code path. */
  declaredButUnused?: boolean;
}

export type EnvProblem = "missing" | "invalid";

export interface EnvIssue {
  name: string;
  service: EnvService;
  problem: EnvProblem;
  /** Why the value is invalid (never contains the value itself). */
  reason?: string;
  feature: string;
  action: string;
  secret: boolean;
}

export interface EnvValidationResult {
  ok: boolean;
  issues: EnvIssue[];
  missing: EnvIssue[];
  invalid: EnvIssue[];
}

// ─── Validators ─────────────────────────────────────────────────────────────

export function isPostgresUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "DATABASE_URL is not a valid URL. Expected a value such as postgres://user:password@host:5432/database.";
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return `DATABASE_URL uses the unsupported scheme "${url.protocol.replace(":", "")}". Expected postgres:// or postgresql://.`;
  }
  if (!url.hostname) return "DATABASE_URL does not contain a database host name.";
  if (!url.pathname || url.pathname === "/") return "DATABASE_URL does not contain a database name.";
  return null;
}

export function isHttpUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "The value is not a valid URL. Expected an absolute URL such as https://example.com.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `The URL must use http:// or https:// (received "${url.protocol.replace(":", "")}").`;
  if (!url.hostname) return "The URL does not contain a host name.";
  return null;
}

export function minLength(n: number) {
  return (value: string): string | null => (value.length >= n ? null : `The value must be at least ${n} characters long (it has ${value.length}).`);
}

export function intRange(min: number, max: number) {
  return (value: string): string | null => {
    const n = Number(value);
    if (!Number.isInteger(n)) return "The value must be a whole number.";
    if (n < min || n > max) return `The value must be between ${min} and ${max}.`;
    return null;
  };
}

export function isBoolean(value: string): string | null {
  return /^(true|false|1|0|yes|no|on|off)$/i.test(value) ? null : 'The value must be a boolean ("true" or "false").';
}

export function isEncryptionKey(value: string): string | null {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 32) return null;
  if (value.length >= 32) return null;
  return "The key must be 32 bytes: 64 hexadecimal characters, a 32-byte base64 string, or a passphrase of at least 32 characters.";
}

export function isFromAddress(value: string): string | null {
  const m = /^(?:[^<>]*<\s*)?([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)\s*>?$/.exec(value.trim());
  return m ? null : 'The value must be an email address, optionally in the form "Taleora <noreply@example.com>".';
}

export function isCookieName(value: string): string | null {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? null : "The cookie name may only contain letters, numbers, underscores and hyphens (max 64 characters).";
}

export function isLogLevel(value: string): string | null {
  return ["debug", "info", "warn", "error"].includes(value) ? null : 'The value must be one of: debug, info, warn, error.';
}

export function isAuthSecret(value: string): string | null {
  if (/^replace-me/i.test(value)) return 'The value is still the placeholder from .env.example ("replace-me…").';
  if (value.length < 32) return `The value must be at least 32 characters long (it has ${value.length}).`;
  return null;
}

// ─── Registry ───────────────────────────────────────────────────────────────

export const ENV_VARS: EnvVarSpec[] = [
  // Database
  {
    name: "DATABASE_URL",
    service: "database",
    requirement: "production",
    secret: true,
    feature: "every feature that reads or writes data (all of Taleora)",
    description: "PostgreSQL connection string. Without it the app only works in local development, where it falls back to embedded PGlite.",
    validate: isPostgresUrl,
    usedBy: ["src/lib/db/index.ts", "drizzle.config.ts"],
  },
  {
    name: "PGLITE_DATA_DIR",
    service: "dev",
    requirement: "optional",
    secret: false,
    feature: "local development database persistence only",
    description: "Directory for the embedded PGlite database used in local development when DATABASE_URL is unset.",
    usedBy: ["src/lib/db/index.ts"],
  },
  {
    name: "PGLITE_IN_MEMORY",
    service: "dev",
    requirement: "optional",
    secret: false,
    feature: "test runs only",
    description: 'Set to "true" to keep the embedded PGlite database in memory (used by the test suite).',
    validate: isBoolean,
    usedBy: ["src/lib/db/index.ts", "vitest.config.ts"],
  },

  // Auth
  {
    name: "AUTH_SECRET",
    service: "auth",
    requirement: "production",
    secret: true,
    feature: "sign-in, sessions, email verification and password reset (all authentication)",
    description: "Secret used to key the hashes of session, verification and password-reset tokens. At least 32 random characters.",
    validate: isAuthSecret,
    usedBy: ["src/lib/auth/tokens.ts"],
  },
  {
    name: "SESSION_COOKIE_NAME",
    service: "auth",
    requirement: "optional",
    secret: false,
    feature: "session cookie name",
    description: 'Name of the session cookie (defaults to "taleora_session").',
    validate: isCookieName,
    usedBy: ["src/lib/auth/session.ts"],
  },
  {
    name: "AUTH_URL",
    service: "app",
    requirement: "optional",
    secret: false,
    feature: "fallback base URL for links in emails and the CSRF origin allowlist",
    description: "Legacy base URL. NEXT_PUBLIC_APP_URL takes precedence.",
    validate: isHttpUrl,
    usedBy: ["src/lib/api/handler.ts", "src/lib/auth/verification.ts"],
  },

  // App
  {
    name: "NEXT_PUBLIC_APP_URL",
    service: "app",
    requirement: "production",
    secret: false,
    feature: "links in verification and password-reset emails, and the CSRF origin allowlist",
    description: "Public base URL of the deployment, e.g. https://taleora.app.",
    validate: isHttpUrl,
    usedBy: ["src/lib/auth/verification.ts", "src/lib/api/handler.ts"],
  },

  // AI
  {
    name: "AI_CONFIG_ENCRYPTION_KEY",
    service: "ai",
    requirement: "optional",
    secret: true,
    feature: "storing and reading AI provider API keys in the database (required for AI generation once a key has been saved)",
    description: "32-byte key (64 hex characters, base64, or a passphrase of at least 32 characters) used to encrypt provider API keys at rest.",
    validate: isEncryptionKey,
    usedBy: ["src/lib/security/encryption.ts"],
  },
  {
    name: "AGNES_API_KEY",
    service: "ai",
    requirement: "optional",
    secret: true,
    feature: "seeding the default Agnes AI provider (AI generation uses the key stored in Admin → AI Providers at runtime)",
    description: "API key for the Agnes AI provider, used by the seed script.",
    usedBy: ["worker/src/seed.ts"],
  },
  {
    name: "AGNES_BASE_URL",
    service: "ai",
    requirement: "optional",
    secret: false,
    feature: "seeding the default Agnes AI provider",
    description: "Base URL of the Agnes AI OpenAI-compatible API.",
    validate: isHttpUrl,
    usedBy: ["worker/src/seed.ts", "src/lib/ai/adapters/agnes.ts"],
  },
  {
    name: "AGNES_DEFAULT_MODEL",
    service: "ai",
    requirement: "optional",
    secret: false,
    feature: "seeding the default Agnes AI provider",
    description: "Default Agnes text model identifier used by the seed script.",
    usedBy: ["worker/src/seed.ts"],
  },
  {
    name: "OPENAI_API_KEY",
    service: "ai",
    requirement: "optional",
    secret: true,
    feature: "an OpenAI-compatible provider added through Admin → AI Providers (stored in the database, not read from this variable at runtime)",
    description: "Declared for convenience. Runtime provider keys are stored encrypted in the database.",
    declaredButUnused: true,
    usedBy: [],
  },
  {
    name: "OPENAI_BASE_URL",
    service: "ai",
    requirement: "optional",
    secret: false,
    feature: "an OpenAI-compatible provider",
    description: "Declared for convenience. Runtime provider base URLs are stored in the database.",
    validate: isHttpUrl,
    declaredButUnused: true,
    usedBy: [],
  },
  {
    name: "OPENAI_DEFAULT_MODEL",
    service: "ai",
    requirement: "optional",
    secret: false,
    feature: "an OpenAI-compatible provider",
    description: "Declared for convenience. Runtime model identifiers are stored in the database.",
    declaredButUnused: true,
    usedBy: [],
  },
  {
    name: "HF_TOKEN",
    service: "ai",
    requirement: "optional",
    secret: true,
    feature: "a Hugging Face provider (future)",
    description: "Declared for future use. Not read by any code path.",
    declaredButUnused: true,
    usedBy: [],
  },

  // Storage
  {
    name: "CLOUDINARY_CLOUD_NAME",
    service: "storage",
    requirement: "conditional",
    secret: false,
    feature: "cloud file storage for uploads and exports",
    description: "Cloudinary cloud name. All three CLOUDINARY_* variables must be set together.",
    requiredWith: ["CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"],
    usedBy: ["src/lib/storage/cloudinary.ts"],
  },
  {
    name: "CLOUDINARY_API_KEY",
    service: "storage",
    requirement: "conditional",
    secret: true,
    feature: "cloud file storage for uploads and exports",
    description: "Cloudinary API key. All three CLOUDINARY_* variables must be set together.",
    requiredWith: ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_SECRET"],
    usedBy: ["src/lib/storage/cloudinary.ts"],
  },
  {
    name: "CLOUDINARY_API_SECRET",
    service: "storage",
    requirement: "conditional",
    secret: true,
    feature: "cloud file storage for uploads and exports",
    description: "Cloudinary API secret. All three CLOUDINARY_* variables must be set together.",
    requiredWith: ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY"],
    usedBy: ["src/lib/storage/cloudinary.ts"],
  },

  // Email
  {
    name: "RESEND_API_KEY",
    service: "email",
    requirement: "optional",
    secret: true,
    feature: "verification and password-reset email delivery",
    description: "Resend API key. Without it emails are only written to the local log and are never delivered.",
    usedBy: ["src/lib/auth/email.ts"],
  },
  {
    name: "RESEND_FROM_EMAIL",
    service: "email",
    requirement: "conditional",
    secret: false,
    feature: "email delivery",
    description: "Sender address used for outgoing email.",
    validate: isFromAddress,
    requiredWith: ["RESEND_API_KEY"],
    usedBy: ["src/lib/auth/email.ts"],
  },

  // Payments
  {
    name: "PAYSTACK_SECRET_KEY",
    service: "payments",
    requirement: "optional",
    secret: true,
    feature: "Paystack payment verification",
    description: "Paystack secret key used to verify transactions server-side.",
    usedBy: ["src/app/api/v1/payments/verify/route.ts", "src/app/api/v1/payments/webhooks/paystack/route.ts"],
  },
  {
    name: "PAYSTACK_WEBHOOK_SECRET",
    service: "payments",
    requirement: "optional",
    secret: true,
    feature: "Paystack webhook signature verification",
    description: "Paystack webhook secret. Falls back to PAYSTACK_SECRET_KEY when unset.",
    usedBy: ["src/app/api/v1/payments/webhooks/paystack/route.ts"],
  },
  {
    name: "PAYSTACK_PUBLIC_KEY",
    service: "payments",
    requirement: "optional",
    secret: false,
    feature: "Paystack checkout (not implemented server-side)",
    description: "Declared in .env.example but not read by any code path.",
    declaredButUnused: true,
    usedBy: [],
  },
  {
    name: "STRIPE_WEBHOOK_SECRET",
    service: "payments",
    requirement: "optional",
    secret: true,
    feature: "Stripe webhook signature verification",
    description: "Stripe webhook signing secret.",
    usedBy: ["src/app/api/v1/payments/webhooks/stripe/route.ts"],
  },
  {
    name: "STRIPE_SECRET_KEY",
    service: "payments",
    requirement: "optional",
    secret: true,
    feature: "Stripe API calls (not implemented server-side)",
    description: "Declared in .env.example but not read by any code path.",
    declaredButUnused: true,
    usedBy: [],
  },

  // Worker
  {
    name: "WORKER_POLL_INTERVAL_MS",
    service: "worker",
    requirement: "optional",
    secret: false,
    feature: "background worker polling interval",
    description: "How often the worker looks for queued jobs (default 1500 ms).",
    validate: intRange(100, 60_000),
    usedBy: ["worker/src/index.ts"],
  },
  {
    name: "WORKER_LEASE_MS",
    service: "worker",
    requirement: "optional",
    secret: false,
    feature: "stale-job recovery in the background worker",
    description: "How long a processing job may run before another worker may recover it (default 120000 ms).",
    validate: intRange(5_000, 3_600_000),
    usedBy: ["worker/src/index.ts"],
  },
  {
    name: "WORKER_MAX_RETRIES",
    service: "worker",
    requirement: "optional",
    secret: false,
    feature: "automatic retries of failed generation jobs",
    description: "Maximum automatic retries per job (default 3).",
    validate: intRange(0, 20),
    usedBy: ["worker/src/index.ts"],
  },
  {
    name: "WORKER_CONCURRENCY",
    service: "worker",
    requirement: "optional",
    secret: false,
    feature: "background worker parallelism",
    description: "Declared in .env.example but not read: the worker processes one job at a time.",
    validate: intRange(1, 100),
    declaredButUnused: true,
    usedBy: [],
  },
  {
    name: "USE_PG_BOSS",
    service: "worker",
    requirement: "optional",
    secret: false,
    feature: "pg-boss queue backend",
    description: "Declared in .env.example but not read: the worker polls the generation_jobs table directly and does not use pg-boss.",
    validate: isBoolean,
    declaredButUnused: true,
    usedBy: [],
  },

  // Observability
  {
    name: "LOG_LEVEL",
    service: "observability",
    requirement: "optional",
    secret: false,
    feature: "server log verbosity",
    description: "Minimum log level: debug, info, warn or error.",
    validate: isLogLevel,
    usedBy: ["src/lib/logging/index.ts", "src/lib/errors/log.ts"],
  },
  {
    name: "LOG_STACK_TRACES",
    service: "observability",
    requirement: "optional",
    secret: false,
    feature: "stack traces in server logs",
    description: 'Set to "false" to omit stack traces from server logs.',
    validate: isBoolean,
    usedBy: ["src/lib/errors/log.ts"],
  },

  {
    name: "LOG_DEV_EMAIL_LINKS",
    service: "dev",
    requirement: "optional",
    secret: false,
    feature: "printing verification / password-reset links in local development when RESEND_API_KEY is unset",
    description: 'Set to "true" outside production to print the one-time links from undelivered emails. Never enable this in production: the links are credentials.',
    validate: isBoolean,
    usedBy: ["src/lib/auth/email.ts"],
  },

  // Seed script (not needed at runtime)
  {
    name: "ADMIN_EMAIL",
    service: "dev",
    requirement: "optional",
    secret: false,
    feature: "seeding the first super-administrator (npm run seed)",
    description: "Email address of the first SUPER_ADMIN account created by the seed script.",
    usedBy: ["worker/src/seed.ts"],
  },
  {
    name: "ADMIN_PASSWORD",
    service: "dev",
    requirement: "optional",
    secret: true,
    feature: "seeding the first super-administrator (npm run seed)",
    description: "Password of the first SUPER_ADMIN account created by the seed script.",
    usedBy: ["worker/src/seed.ts"],
  },
];

const SPEC_BY_NAME = new Map<string, EnvVarSpec>(ENV_VARS.map((v) => [v.name, v]));

export function envSpec(name: string): EnvVarSpec | undefined {
  return SPEC_BY_NAME.get(name);
}

function isSet(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isProduction(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "production";
}

function requirementApplies(spec: EnvVarSpec, env: NodeJS.ProcessEnv): boolean {
  switch (spec.requirement) {
    case "required":
      return true;
    case "production":
      return isProduction(env);
    case "conditional":
      return (spec.requiredWith ?? []).some((other) => isSet(env[other]));
    case "optional":
      return false;
  }
}

function issueFor(spec: EnvVarSpec, problem: EnvProblem, reason?: string): EnvIssue {
  const action =
    problem === "missing"
      ? `Add ${spec.name} to your deployment environment and restart the application.`
      : `Correct the value of ${spec.name} in your deployment environment and restart the application.`;
  return { name: spec.name, service: spec.service, problem, reason, feature: spec.feature, action, secret: spec.secret };
}

/** Validate a single variable. Returns null when it is absent and not required. */
export function checkEnvVar(name: string, env: NodeJS.ProcessEnv = process.env): EnvIssue | null {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) return null;
  const value = env[name];
  if (!isSet(value)) {
    return requirementApplies(spec, env) ? issueFor(spec, "missing") : null;
  }
  const reason = spec.validate ? spec.validate(value.trim()) : null;
  return reason ? issueFor(spec, "invalid", reason) : null;
}

/**
 * Validate every declared variable (or only those belonging to the given services).
 * Optional integrations only produce issues when they are partially configured, so an
 * unconfigured optional integration never blocks unrelated features.
 */
export function validateEnv(opts: { services?: EnvService[]; env?: NodeJS.ProcessEnv } = {}): EnvValidationResult {
  const env = opts.env ?? process.env;
  const specs = opts.services?.length ? ENV_VARS.filter((v) => opts.services!.includes(v.service)) : ENV_VARS;
  const issues: EnvIssue[] = [];
  for (const spec of specs) {
    const issue = checkEnvVar(spec.name, env);
    if (issue) issues.push(issue);
  }
  return {
    ok: issues.length === 0,
    issues,
    missing: issues.filter((i) => i.problem === "missing"),
    invalid: issues.filter((i) => i.problem === "invalid"),
  };
}

/** True when the variable is set (and valid, when a validator exists). */
export function isEnvConfigured(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) return isSet(env[name]);
  const value = env[name];
  if (!isSet(value)) return false;
  return spec.validate ? spec.validate(value.trim()) === null : true;
}

/** True when every variable in the group is set and valid. */
export function isEnvGroupConfigured(names: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  return names.every((n) => isEnvConfigured(n, env));
}

function formatNames(names: string[]): string {
  return names.join(", ");
}

/**
 * Require a set of environment variables for a feature. Throws an AppError that names
 * every missing or invalid variable and the feature it affects.
 */
export function requireEnv(names: string[], ctx: { feature: string; env?: NodeJS.ProcessEnv }): void {
  const env = ctx.env ?? process.env;
  const missing: EnvVarSpec[] = [];
  const invalid: Array<{ spec: EnvVarSpec; reason: string }> = [];

  for (const name of names) {
    const spec = SPEC_BY_NAME.get(name);
    const value = env[name];
    if (!isSet(value)) {
      missing.push(spec ?? { name, service: "core", requirement: "required", secret: true, feature: ctx.feature, description: "", usedBy: [] });
      continue;
    }
    const reason = spec?.validate ? spec.validate(value.trim()) : null;
    if (reason) invalid.push({ spec: spec ?? { name, service: "core", requirement: "required", secret: true, feature: ctx.feature, description: "", usedBy: [] }, reason });
  }

  if (missing.length === 0 && invalid.length === 0) return;

  if (missing.length > 0) {
    const names2 = formatNames(missing.map((s) => s.name));
    throw new AppError({
      code: "ENV_MISSING",
      message:
        missing.length === 1
          ? `${ctx.feature} is unavailable because ${names2} is not configured. Add the variable to your deployment environment and restart the application.`
          : `${ctx.feature} is unavailable because these environment variables are not configured: ${names2}. Add them to your deployment environment and restart the application.`,
      action: `Add ${names2} to your deployment environment and restart the application.`,
      details: {
        variables: missing.map((s) => s.name),
        affectedService: missing[0].service,
        feature: ctx.feature,
      },
      meta: { envMissing: missing.map((s) => s.name), feature: ctx.feature },
    });
  }

  const first = invalid[0];
  throw new AppError({
    code: "ENV_INVALID",
    message: `${ctx.feature} is unavailable because ${formatNames(invalid.map((i) => i.spec.name))} ${invalid.length === 1 ? "has an invalid value" : "have invalid values"}. ${first.reason}`,
    action: `Correct ${formatNames(invalid.map((i) => i.spec.name))} in your deployment environment and restart the application.`,
    details: {
      variables: invalid.map((i) => i.spec.name),
      reasons: invalid.map((i) => ({ name: i.spec.name, reason: i.reason })),
      affectedService: first.spec.service,
      feature: ctx.feature,
    },
    meta: { envInvalid: invalid.map((i) => i.spec.name), feature: ctx.feature },
  });
}

/** Human-readable summary of an issue, e.g. for startup logs. */
export function describeIssue(issue: EnvIssue): string {
  if (issue.problem === "missing") {
    return `${issue.name} is not configured — affects ${issue.feature}. ${issue.action}`;
  }
  return `${issue.name} is invalid (${issue.reason ?? "failed validation"}) — affects ${issue.feature}. ${issue.action}`;
}

export interface EnvDiagnostic {
  name: string;
  service: EnvService;
  requirement: EnvRequirement;
  secret: boolean;
  feature: string;
  description: string;
  /** Whether the variable is present in this process's environment. */
  configured: boolean;
  valid: boolean;
  problem: EnvProblem | null;
  reason: string | null;
  /** Whether the variable is required in this environment. */
  requiredHere: boolean;
  usedBy: string[];
  declaredButUnused: boolean;
}

/**
 * Diagnostics for the admin dashboard. Never includes values — only names, status and
 * the reason a value is invalid.
 */
export function envDiagnostics(opts: { services?: EnvService[]; env?: NodeJS.ProcessEnv } = {}): EnvDiagnostic[] {
  const env = opts.env ?? process.env;
  const specs = opts.services?.length ? ENV_VARS.filter((v) => opts.services!.includes(v.service)) : ENV_VARS;
  return specs.map((spec) => {
    const value = env[spec.name];
    const configured = isSet(value);
    const reason = configured && spec.validate ? spec.validate(value.trim()) : null;
    return {
      name: spec.name,
      service: spec.service,
      requirement: spec.requirement,
      secret: spec.secret,
      feature: spec.feature,
      description: spec.description,
      configured,
      valid: configured && !reason,
      problem: !configured ? (requirementApplies(spec, env) ? "missing" : null) : reason ? "invalid" : null,
      reason: reason ?? null,
      requiredHere: requirementApplies(spec, env),
      usedBy: spec.usedBy,
      declaredButUnused: spec.declaredButUnused ?? false,
    };
  });
}

/**
 * Startup validation: logs a structured report of every missing or invalid variable.
 * Never throws — a missing optional integration must not stop the application from
 * starting, and a missing core variable will produce a precise error at the point of
 * use (or at the first request).
 */
export function reportEnvIssues(env: NodeJS.ProcessEnv = process.env, opts: { service?: string } = {}): EnvValidationResult {
  const result = validateEnv({ env });
  const payload = {
    service: opts.service ?? "web",
    environment: env.NODE_ENV ?? "development",
    vercelEnv: env.VERCEL_ENV ?? null,
    missing: result.missing.map((i) => ({ name: i.name, service: i.service, feature: i.feature })),
    invalid: result.invalid.map((i) => ({ name: i.name, service: i.service, reason: i.reason })),
  };
  const line = JSON.stringify({ level: result.ok ? "info" : "warn", msg: "env_validation", time: new Date().toISOString(), ...payload });
  if (result.ok) process.stdout.write(line + "\n");
  else process.stderr.write(line + "\n");
  return result;
}
