import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression tests for GET /api/v1/health.
 *
 * A health endpoint must always answer with its monitoring body — including when the
 * database cannot be obtained at all (missing DATABASE_URL, unreachable host, exhausted
 * pool). Before the fix, `getDb()` was called outside the try/catch, so such a failure
 * escaped the handler and came back as a generic error envelope instead of the checks.
 */
const getDb = vi.fn();

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: (...args: unknown[]) => getDb(...args) };
});

import { appError } from "@/lib/errors";
import { GET as healthGET } from "@/app/api/v1/health/route";

function request() {
  return new Request("http://localhost:3000/api/v1/health", { method: "GET", headers: { host: "localhost:3000" } });
}

async function call() {
  const res = await healthGET(request(), { params: {} } as any);
  return { status: res.status, headers: res.headers, body: await res.json() };
}

beforeEach(() => {
  getDb.mockReset();
});

describe("GET /api/v1/health", () => {
  it("reports healthy when the database and the job queue answer", async () => {
    getDb.mockResolvedValue({
      execute: vi.fn(async () => ({ rows: [] })),
      select: vi.fn(() => ({ from: () => ({ where: () => Promise.resolve([{ c: 2 }]) }) })),
    });

    const res = await call();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.status).toBe("healthy");
    expect(res.body.checks.db).toEqual({ ok: true });
    expect(res.body.checks.queue).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    // Anonymous callers never see the database kind or the configuration version.
    expect(res.body.dbKind).toBeUndefined();
    expect(res.body.configVersion).toBeUndefined();
    expect(res.body.queued).toBeUndefined();
  });

  it("answers 503 with a failed check when the database cannot be obtained", async () => {
    getDb.mockRejectedValue(appError("DB_URL_MISSING"));

    const res = await call();
    expect(res.status).toBe(503);
    expect(res.body.ok).toBe(false);
    expect(res.body.success).toBe(false);
    expect(res.body.status).toBe("degraded");
    expect(res.body.checks.db).toEqual({ ok: false, code: "DB_URL_MISSING" });
    expect(res.body.checks.queue).toEqual({ ok: false, code: "DB_URL_MISSING" });
    // The monitoring body, not the API error envelope.
    expect(res.body.error).toBeUndefined();
    expect(res.headers.get("x-request-id")).toBe(res.body.requestId);
  });

  it("classifies an unexpected connection failure instead of throwing", async () => {
    getDb.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" }));

    const res = await call();
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("degraded");
    expect(res.body.checks.db.ok).toBe(false);
    expect(typeof res.body.checks.db.code).toBe("string");
    expect(res.body.checks.db.code.length).toBeGreaterThan(0);
    // The driver's message must not leak to anonymous callers.
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|10\.0\.0\.1/);
  });

  it("reports the database as failed when the probe query fails", async () => {
    getDb.mockResolvedValue({
      execute: vi.fn(async () => { throw appError("DB_CONNECTION_TIMEOUT"); }),
      select: vi.fn(() => ({ from: () => ({ where: () => Promise.resolve([{ c: 0 }]) }) })),
    });

    const res = await call();
    expect(res.status).toBe(503);
    expect(res.body.checks.db).toEqual({ ok: false, code: "DB_CONNECTION_TIMEOUT" });
    expect(res.body.checks.queue).toEqual({ ok: true });
  });
});
