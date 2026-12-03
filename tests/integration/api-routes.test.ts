import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { getDb, runMigrations } from "@/lib/db";
import { users, plans, subscriptions, creditAccounts, projects, files, exportJobs, featureFlags, generationJobs } from "@/lib/db/schema";
import { createSession, SESSION_COOKIE_NAME } from "@/lib/auth/session";
import { enqueueJob } from "@/lib/jobs/service";
import { storeObject } from "@/lib/storage";
import { eq } from "drizzle-orm";

import { GET as meGET } from "@/app/api/v1/auth/me/route";
import { POST as logoutPOST } from "@/app/api/v1/auth/logout/route";
import { DELETE as sessionsDELETE } from "@/app/api/v1/auth/sessions/route";
import { GET as adminOverviewGET } from "@/app/api/v1/admin/overview/route";
import { GET as adminUsersGET } from "@/app/api/v1/admin/users/route";
import { GET as adminUsageGET } from "@/app/api/v1/admin/ai-usage/route";
import { POST as adminFlagsPOST } from "@/app/api/v1/admin/flags/route";
import { PATCH as projectPATCH, GET as projectGET } from "@/app/api/v1/projects/[id]/route";
import { POST as cancelPOST } from "@/app/api/v1/jobs/[id]/cancel/route";
import { GET as jobsGET } from "@/app/api/v1/jobs/route";
import { POST as exportsPOST } from "@/app/api/v1/exports/route";
import { GET as downloadGET } from "@/app/api/v1/exports/[id]/download/route";
import { GET as filesGET } from "@/app/api/v1/files/[kind]/[key]/route";
import { POST as avatarPOST } from "@/app/api/v1/uploads/avatar/route";
import { POST as paystackWebhook } from "@/app/api/v1/payments/webhooks/paystack/route";
import { POST as stripeWebhook } from "@/app/api/v1/payments/webhooks/stripe/route";

const BASE = "http://localhost:3000";
const USER_ID = "30000000-0000-4000-8000-000000000001";
const OTHER_ID = "30000000-0000-4000-8000-000000000002";
const ADMIN_ID = "30000000-0000-4000-8000-000000000003";
const PLAN_ID = "30000000-0000-4000-8000-000000000010";
const PROJECT_ID = "30000000-0000-4000-8000-000000000020";
const MISSING_ID = "30000000-0000-4000-8000-0000000000ff";
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

let userToken = "";
let otherToken = "";
let adminToken = "";
let storageDir = "";

interface CallOptions {
  method?: string;
  url?: string;
  token?: string | null;
  body?: unknown;
  params?: Record<string, string>;
  headers?: Record<string, string>;
  rawBody?: string;
}

async function call(handler: (req: Request, ctx?: any) => Promise<Response>, opts: CallOptions = {}) {
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { host: "localhost:3000", ...(opts.headers ?? {}) };
  if (opts.token) headers.cookie = `${SESSION_COOKIE_NAME}=${opts.token}`;
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  const req = new Request(`${BASE}${opts.url ?? "/"}`, { method, headers, body });
  const res = await handler(req, { params: opts.params ?? {} });
  const text = await res.text();
  let json: any = undefined;
  try { json = JSON.parse(text); } catch { /* not JSON (file download, SSE) */ }
  return { status: res.status, headers: res.headers, body: json, text };
}

function expectErrorEnvelope(res: Awaited<ReturnType<typeof call>>, code: string, status: number) {
  expect(res.status, `${code}: ${res.text}`).toBe(status);
  expect(res.body.ok).toBe(false);
  expect(res.body.success).toBe(false);
  expect(res.body.error.code).toBe(code);
  expect(res.body.error.status).toBe(status);
  expect(typeof res.body.error.message).toBe("string");
  expect(res.body.error.message.length).toBeGreaterThan(10);
  expect(typeof res.body.error.category).toBe("string");
  expect(typeof res.body.error.timestamp).toBe("string");
  // One ID for the response body, the headers and the server log.
  expect(res.body.error.referenceId).toBe(res.body.requestId);
  expect(res.headers.get("x-request-id")).toBe(res.body.requestId);
  expect(res.headers.get("x-reference-id")).toBe(res.body.requestId);
  expect(res.headers.get("x-error-code")).toBe(code);
  expect(res.headers.get("cache-control")).toBe("no-store");
  // No internals leak.
  const serialized = JSON.stringify(res.body);
  expect(serialized).not.toMatch(/\"stack\"|node_modules|\$argon2|postgres:\/\//i);
}

beforeAll(async () => {
  storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "taleora-api-"));
  process.env.TALEORA_STORAGE_DIR = storageDir;
  await getDb();
  try { await runMigrations(); } catch { /* already applied */ }
  const db = await getDb();
  await db.insert(plans).values({
    id: PLAN_ID, code: "free", name: "Free", monthlyPriceCents: 0, annualPriceCents: 0,
    generationCredits: 20, humanizationLimit: 5, maxProjects: 2, maxChapters: 10,
    maxManuscriptWords: 5000, exportEnabled: false, features: [], modelAccess: [], sortOrder: 0, isActive: true,
  }).onConflictDoNothing();
  for (const [id, email, role] of [[USER_ID, "api-user@example.com", "USER"], [OTHER_ID, "api-other@example.com", "USER"], [ADMIN_ID, "api-admin@example.com", "ADMIN"]] as const) {
    await db.insert(users).values({ id, email, name: role === "ADMIN" ? "Admin" : "User", passwordHash: "$argon2id$fakehash", role, status: "ACTIVE" }).onConflictDoNothing();
    await db.insert(subscriptions).values({ id: crypto.randomUUID(), userId: id, planId: PLAN_ID, status: "active", provider: "manual", currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * 86400_000) }).onConflictDoNothing();
    await db.insert(creditAccounts).values({ id: crypto.randomUUID(), userId: id, balance: 20, allocated: 0 }).onConflictDoNothing();
  }
  await db.insert(projects).values({ id: PROJECT_ID, userId: USER_ID, title: "API Test Project", status: "draft", version: 1 }).onConflictDoNothing();

  userToken = (await createSession(USER_ID)).token;
  otherToken = (await createSession(OTHER_ID)).token;
  adminToken = (await createSession(ADMIN_ID)).token;
}, 60000);

afterAll(async () => {
  if (storageDir) await fs.rm(storageDir, { recursive: true, force: true }).catch(() => {});
});

describe("request boundary", () => {
  it("rejects an unauthenticated request with the standard 401 envelope", async () => {
    const res = await call(meGET, { url: "/api/v1/auth/me" });
    expectErrorEnvelope(res, "UNAUTHENTICATED", 401);
    expect(res.body.error.message).toMatch(/sign(ed)? in/i);
  });

  it("explains an invalid session instead of a bare 401", async () => {
    const res = await call(meGET, { url: "/api/v1/auth/me", token: "not-a-real-session-token" });
    expectErrorEnvelope(res, "SESSION_INVALID", 401);
  });

  it("returns the success envelope for an authenticated request", async () => {
    const res = await call(meGET, { url: "/api/v1/auth/me", token: userToken });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.email).toBe("api-user@example.com");
    expect(res.body.data.user).not.toHaveProperty("passwordHash");
    expect(res.headers.get("x-request-id")).toBe(res.body.requestId);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps a client-supplied request ID when it is safe", async () => {
    const res = await call(meGET, { url: "/api/v1/auth/me", headers: { "x-request-id": "trace-abc-12345" } });
    expect(res.body.requestId).toBe("trace-abc-12345");
    expect(res.headers.get("x-request-id")).toBe("trace-abc-12345");
  });

  it("blocks a mutating request from an untrusted origin", async () => {
    const res = await call(logoutPOST, { method: "POST", url: "/api/v1/auth/logout", token: userToken, headers: { origin: "https://evil.example" } });
    expectErrorEnvelope(res, "CSRF_ORIGIN_UNTRUSTED", 403);
    // The session is still usable.
    expect((await call(meGET, { url: "/api/v1/auth/me", token: userToken })).status).toBe(200);
  });

  it("rejects a malformed path parameter before it reaches the database", async () => {
    const res = await call(projectPATCH, {
      method: "PATCH", url: "/api/v1/projects/not-a-uuid", token: userToken, params: { id: "not-a-uuid" },
      body: { title: "New title" },
    });
    expectErrorEnvelope(res, "INVALID_PATH_PARAMETER", 400);
    expect(res.body.error.details.fields[0].field).toBe("project id");
  });

  it("distinguishes a missing resource from an invalid one", async () => {
    const res = await call(projectGET, { url: `/api/v1/projects/${MISSING_ID}`, token: userToken, params: { id: MISSING_ID } });
    expectErrorEnvelope(res, "PROJECT_NOT_FOUND", 404);
  });

  it("does not reveal another account's project", async () => {
    const res = await call(projectGET, { url: `/api/v1/projects/${PROJECT_ID}`, token: otherToken, params: { id: PROJECT_ID } });
    expectErrorEnvelope(res, "RESOURCE_OWNERSHIP_REQUIRED", 403);
  });

  it("rejects invalid query parameters with a precise message", async () => {
    const res = await call(jobsGET, { url: "/api/v1/jobs?limit=0", token: userToken });
    expectErrorEnvelope(res, "INVALID_QUERY_PARAMETER", 400);
    expect(res.body.error.message).toContain("limit");
  });
});

describe("admin routes", () => {
  it("requires an administrator", async () => {
    const res = await call(adminOverviewGET, { url: "/api/v1/admin/overview", token: userToken });
    expectErrorEnvelope(res, "ADMIN_REQUIRED", 403);
    expect((await call(adminOverviewGET, { url: "/api/v1/admin/overview" })).status).toBe(401);
  });

  it("returns numeric overview statistics including the model count", async () => {
    const res = await call(adminOverviewGET, { url: "/api/v1/admin/overview", token: adminToken });
    expect(res.status).toBe(200);
    const stats = res.body.data.stats;
    for (const key of ["totalUsers", "activeUsers", "totalProjects", "totalChapters", "totalJobs", "failedJobs", "successfulPayments", "totalModels", "totalProviders", "aiTokensIn", "estimatedAiCost"]) {
      expect(typeof stats[key], key).toBe("number");
    }
    expect(stats.totalUsers).toBeGreaterThanOrEqual(3);
  });

  it("never returns password hashes from the user list", async () => {
    const res = await call(adminUsersGET, { url: "/api/v1/admin/users", token: adminToken });
    expect(res.status).toBe(200);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("$argon2id$fakehash");
    expect(serialized).not.toContain("passwordHash");
    expect(res.body.data.users.length).toBeGreaterThan(0);
    expect(res.body.data.users[0]).toHaveProperty("hasPassword");
  });

  it("rejects a non-integer limit", async () => {
    const res = await call(adminUsageGET, { url: "/api/v1/admin/ai-usage?limit=many", token: adminToken });
    expectErrorEnvelope(res, "INVALID_QUERY_PARAMETER", 400);
  });

  it("reports a duplicate feature flag as a conflict", async () => {
    const key = `test_flag_${Date.now()}`;
    const first = await call(adminFlagsPOST, { method: "POST", url: "/api/v1/admin/flags", token: adminToken, body: { key, enabled: true } });
    expect(first.status).toBe(200);
    expect(first.body.data.created).toBe(true);
    const second = await call(adminFlagsPOST, { method: "POST", url: "/api/v1/admin/flags", token: adminToken, body: { key, enabled: true } });
    expectErrorEnvelope(second, "FEATURE_FLAG_ALREADY_EXISTS", 409);
    const db = await getDb();
    await db.delete(featureFlags).where(eq(featureFlags.key, key));
  });

  it("validates the feature flag key", async () => {
    const res = await call(adminFlagsPOST, { method: "POST", url: "/api/v1/admin/flags", token: adminToken, body: { key: "not a valid key!" } });
    expectErrorEnvelope(res, "VALIDATION_FAILED", 422);
    expect(res.body.error.details.fields[0].field).toBe("key");
  });
});

describe("generation jobs", () => {
  it("cancels a queued job and then explains that it is already cancelled", async () => {
    const { id } = await enqueueJob({ userId: USER_ID, jobType: "OUTLINE_GENERATION", payload: { projectId: PROJECT_ID }, idempotencyKey: `api-cancel-${Date.now()}` });

    const foreign = await call(cancelPOST, { method: "POST", url: `/api/v1/jobs/${id}/cancel`, token: otherToken, params: { id } });
    expectErrorEnvelope(foreign, "JOB_NOT_FOUND", 404);

    const first = await call(cancelPOST, { method: "POST", url: `/api/v1/jobs/${id}/cancel`, token: userToken, params: { id } });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ cancelled: true, jobId: id, status: "CANCELLED" });

    const second = await call(cancelPOST, { method: "POST", url: `/api/v1/jobs/${id}/cancel`, token: userToken, params: { id } });
    expectErrorEnvelope(second, "JOB_ALREADY_CANCELLED", 409);
  });

  it("rejects a malformed job id", async () => {
    const res = await call(cancelPOST, { method: "POST", url: "/api/v1/jobs/123/cancel", token: userToken, params: { id: "123" } });
    expectErrorEnvelope(res, "INVALID_PATH_PARAMETER", 400);
  });
});

describe("exports and files", () => {
  it("requires a project id", async () => {
    const res = await call(exportsPOST, { method: "POST", url: "/api/v1/exports", token: userToken, body: { format: "pdf" } });
    expectErrorEnvelope(res, "MISSING_REQUIRED_FIELD", 400);
    expect(res.body.error.details.fields[0].field).toBe("projectId");
  });

  it("explains that the plan does not include exports", async () => {
    const res = await call(exportsPOST, { method: "POST", url: `/api/v1/exports?projectId=${PROJECT_ID}`, token: userToken, body: { format: "pdf" } });
    expectErrorEnvelope(res, "EXPORT_NOT_ALLOWED", 403);
    expect(res.body.error.details.planCode).toBe("free");
  });

  it("serves a finished export only to its owner", async () => {
    const db = await getDb();
    const stored = await storeObject({ kind: "export", ownerId: USER_ID, fileName: "book.txt", mimeType: "text/plain", buffer: Buffer.from("chapter one", "utf8") });
    const [file] = await db.insert(files).values({ id: crypto.randomUUID(), userId: USER_ID, projectId: PROJECT_ID, kind: "export", provider: "local", url: stored.url, key: stored.key, fileName: "book.txt", mimeType: "text/plain", sizeBytes: stored.sizeBytes }).returning();
    const [job] = await db.insert(exportJobs).values({ id: crypto.randomUUID(), userId: USER_ID, projectId: PROJECT_ID, format: "txt", status: "completed", progress: 100, fileId: file.id, completedAt: new Date() }).returning();

    const owner = await call(downloadGET, { url: `/api/v1/exports/${job.id}/download`, token: userToken, params: { id: job.id } });
    expect(owner.status).toBe(200);
    expect(owner.text).toBe("chapter one");
    expect(owner.headers.get("content-disposition")).toBe('attachment; filename="book.txt"');
    expect(owner.headers.get("content-type")).toBe("text/plain");
    expect(owner.headers.get("cache-control")).toBe("private, no-store");

    const foreign = await call(downloadGET, { url: `/api/v1/exports/${job.id}/download`, token: otherToken, params: { id: job.id } });
    expectErrorEnvelope(foreign, "RESOURCE_OWNERSHIP_REQUIRED", 403);

    // The storage route enforces the same rule independently.
    const key = stored.key.split("/").map(encodeURIComponent).join("/");
    const anon = await call(filesGET, { url: `/api/v1/files/export/${key}`, params: { kind: "export", key: stored.key } });
    expectErrorEnvelope(anon, "UNAUTHENTICATED", 401);
    const other = await call(filesGET, { url: `/api/v1/files/export/${key}`, token: otherToken, params: { kind: "export", key: stored.key } });
    expectErrorEnvelope(other, "RESOURCE_OWNERSHIP_REQUIRED", 403);
    const mine = await call(filesGET, { url: `/api/v1/files/export/${key}`, token: userToken, params: { kind: "export", key: stored.key } });
    expect(mine.status).toBe(200);
    expect(mine.text).toBe("chapter one");
  });

  it("refuses to traverse out of the storage root", async () => {
    const res = await call(filesGET, { url: "/api/v1/files/export/..%2F..%2F..%2Fetc%2Fpasswd", token: userToken, params: { kind: "export", key: "../../../etc/passwd" } });
    expectErrorEnvelope(res, "FILE_PATH_INVALID", 400);
    expect(res.text).not.toContain("root:");
  });

  it("reports an export that is not ready yet", async () => {
    const db = await getDb();
    const [job] = await db.insert(exportJobs).values({ id: crypto.randomUUID(), userId: USER_ID, projectId: PROJECT_ID, format: "pdf", status: "processing", progress: 40 }).returning();
    const res = await call(downloadGET, { url: `/api/v1/exports/${job.id}/download`, token: userToken, params: { id: job.id } });
    expectErrorEnvelope(res, "EXPORT_NOT_READY", 409);
    expect(res.body.error.details).toMatchObject({ status: "processing", progress: 40 });
  });
});

describe("avatar upload", () => {
  it("stores a valid PNG and returns a served URL", async () => {
    const res = await call(avatarPOST, { method: "POST", url: "/api/v1/uploads/avatar", token: userToken, body: { url: `data:image/png;base64,${PNG_1X1}` } });
    expect(res.status).toBe(200);
    expect(res.body.data.avatarUrl).toMatch(/^\/api\/v1\/files\/avatar\//);
    expect(res.body.data.provider).toBe("local");
  });

  it("rejects a file whose contents do not match its declared type", async () => {
    const res = await call(avatarPOST, { method: "POST", url: "/api/v1/uploads/avatar", token: userToken, body: { url: `data:image/png;base64,${Buffer.from("<svg onload=alert(1)>").toString("base64")}` } });
    expectErrorEnvelope(res, "AVATAR_TYPE_MISMATCH", 422);
  });

  it("rejects SVG and plain http URLs", async () => {
    const svg = await call(avatarPOST, { method: "POST", url: "/api/v1/uploads/avatar", token: userToken, body: { url: `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}` } });
    expectErrorEnvelope(svg, "FILE_UNSUPPORTED_FORMAT", 415);
    const insecure = await call(avatarPOST, { method: "POST", url: "/api/v1/uploads/avatar", token: userToken, body: { url: "http://example.com/a.png" } });
    expectErrorEnvelope(insecure, "AVATAR_INVALID", 422);
  });
});

describe("payment webhooks", () => {
  const paystackSecret = "sk_test_paystack_secret";
  const stripeSecret = "whsec_test_stripe_secret";

  function paystackSignature(raw: string, secret = paystackSecret) {
    return crypto.createHmac("sha512", secret).update(raw).digest("hex");
  }
  function stripeHeader(raw: string, secret = stripeSecret, timestamp = Math.floor(Date.now() / 1000)) {
    const sig = crypto.createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
    return `t=${timestamp},v1=${sig}`;
  }

  it("rejects a Paystack event with a missing or wrong signature", async () => {
    process.env.PAYSTACK_WEBHOOK_SECRET = paystackSecret;
    const raw = JSON.stringify({ event: "charge.success", data: { reference: "ref_1", status: "success", amount: 1000 } });

    const missing = await call(paystackWebhook, { method: "POST", url: "/api/v1/payments/webhooks/paystack", rawBody: raw, headers: { "content-type": "application/json" } });
    expectErrorEnvelope(missing, "PAYMENT_WEBHOOK_SIGNATURE_INVALID", 401);

    const wrong = await call(paystackWebhook, { method: "POST", url: "/api/v1/payments/webhooks/paystack", rawBody: raw, headers: { "content-type": "application/json", "x-paystack-signature": paystackSignature(raw, "wrong-secret") } });
    expectErrorEnvelope(wrong, "PAYMENT_WEBHOOK_SIGNATURE_INVALID", 401);
  });

  it("reports a missing webhook secret as a configuration problem", async () => {
    delete process.env.PAYSTACK_WEBHOOK_SECRET;
    delete process.env.PAYSTACK_SECRET_KEY;
    const res = await call(paystackWebhook, { method: "POST", url: "/api/v1/payments/webhooks/paystack", rawBody: "{}", headers: { "content-type": "application/json" } });
    expectErrorEnvelope(res, "PAYMENT_PROVIDER_NOT_CONFIGURED", 503);
  });

  it("accepts a correctly signed Paystack event and ignores unknown references", async () => {
    process.env.PAYSTACK_WEBHOOK_SECRET = paystackSecret;
    const raw = JSON.stringify({ event: "charge.success", data: { reference: `ref_${Date.now()}`, status: "success", amount: 2500, currency: "NGN", customer: { email: "nobody@example.com" } } });
    const res = await call(paystackWebhook, { method: "POST", url: "/api/v1/payments/webhooks/paystack", rawBody: raw, headers: { "content-type": "application/json", "x-paystack-signature": paystackSignature(raw) } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, success: true, data: { received: true } });
  });

  it("rejects a signed Paystack event whose body is not JSON", async () => {
    process.env.PAYSTACK_WEBHOOK_SECRET = paystackSecret;
    const raw = "not-json";
    const res = await call(paystackWebhook, { method: "POST", url: "/api/v1/payments/webhooks/paystack", rawBody: raw, headers: { "content-type": "application/json", "x-paystack-signature": paystackSignature(raw) } });
    expectErrorEnvelope(res, "INVALID_JSON", 400);
  });

  it("rejects a replayed Stripe event", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = stripeSecret;
    const raw = JSON.stringify({ type: "invoice.payment_succeeded", data: { object: { id: "in_1", amount_paid: 500, currency: "usd" } } });
    const old = Math.floor(Date.now() / 1000) - 3600;
    const res = await call(stripeWebhook, { method: "POST", url: "/api/v1/payments/webhooks/stripe", rawBody: raw, headers: { "content-type": "application/json", "stripe-signature": stripeHeader(raw, stripeSecret, old) } });
    expectErrorEnvelope(res, "PAYMENT_WEBHOOK_SIGNATURE_INVALID", 401);
    expect(res.body.error.message).toMatch(/replay/i);
  });

  it("rejects a Stripe event signed with the wrong secret", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = stripeSecret;
    const raw = JSON.stringify({ type: "invoice.payment_succeeded", data: { object: { id: "in_2" } } });
    const res = await call(stripeWebhook, { method: "POST", url: "/api/v1/payments/webhooks/stripe", rawBody: raw, headers: { "content-type": "application/json", "stripe-signature": stripeHeader(raw, "whsec_other") } });
    expectErrorEnvelope(res, "PAYMENT_WEBHOOK_SIGNATURE_INVALID", 401);
  });

  it("accepts a correctly signed Stripe event", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = stripeSecret;
    const raw = JSON.stringify({ type: "invoice.payment_succeeded", data: { object: { id: `in_${Date.now()}`, amount_paid: 500, currency: "usd", customer_email: "api-user@example.com" } } });
    const res = await call(stripeWebhook, { method: "POST", url: "/api/v1/payments/webhooks/stripe", rawBody: raw, headers: { "content-type": "application/json", "stripe-signature": stripeHeader(raw) } });
    expect(res.status).toBe(200);
    expect(res.body.data.received).toBe(true);
  });
});

describe("session lifecycle", () => {
  it("requires a session id to revoke a session", async () => {
    const res = await call(sessionsDELETE, { method: "DELETE", url: "/api/v1/auth/sessions", token: userToken });
    expectErrorEnvelope(res, "MISSING_REQUIRED_FIELD", 400);
  });

  it("signs out, clears the cookie and invalidates the token", async () => {
    const { token } = await createSession(USER_ID);
    const before = await call(meGET, { url: "/api/v1/auth/me", token });
    expect(before.status).toBe(200);

    const res = await call(logoutPOST, { method: "POST", url: "/api/v1/auth/logout", token });
    expect(res.status).toBe(200);
    expect(res.body.data.loggedOut).toBe(true);
    expect(res.headers.get("set-cookie")).toMatch(new RegExp(`${SESSION_COOKIE_NAME}=;`));
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/i);

    const after = await call(meGET, { url: "/api/v1/auth/me", token });
    expectErrorEnvelope(after, "SESSION_INVALID", 401);
  });
});

describe("job queue isolation", () => {
  it("lists only the caller's jobs", async () => {
    const db = await getDb();
    await db.delete(generationJobs).where(eq(generationJobs.userId, USER_ID));
    await enqueueJob({ userId: USER_ID, jobType: "OUTLINE_GENERATION", payload: {}, idempotencyKey: `list-${Date.now()}` });
    const mine = await call(jobsGET, { url: "/api/v1/jobs", token: userToken });
    expect(mine.status).toBe(200);
    expect(mine.body.data.total).toBe(1);
    const theirs = await call(jobsGET, { url: "/api/v1/jobs", token: otherToken });
    expect(theirs.body.data.total).toBe(0);
  });
});
