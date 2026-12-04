import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api/handler";
import { getDb, dbKind } from "@/lib/db";
import { sql, eq, count } from "drizzle-orm";
import { generationJobs, adminSettings } from "@/lib/db/schema";
import { toAppError } from "@/lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Health check — public, no auth.
 *
 * Anonymous callers get only what an uptime monitor needs: whether the database and the
 * job queue answer, and a stable error code when they do not. Raw driver messages, the
 * database kind and the AI configuration version are returned to administrators only,
 * so the endpoint cannot be used to fingerprint the deployment or read internal state.
 */
export const GET = withAuth(async (req, ctx) => {
  const started = Date.now();
  const isAdmin = ctx.user?.role === "ADMIN" || ctx.user?.role === "SUPER_ADMIN";
  const checks: Record<string, { ok: boolean; code?: string }> = {
    db: { ok: false },
    queue: { ok: false },
  };
  let queued: number | null = null;
  let configVersion: number | null = null;

  // A health endpoint must always answer: a failure to obtain the database at all
  // (missing DATABASE_URL, unreachable host, exhausted pool) is reported as a failed
  // check with its catalog code, never as a thrown error.
  let db: Awaited<ReturnType<typeof getDb>> | null = null;
  try {
    db = await getDb();
    await db.execute(sql`select 1`);
    checks.db = { ok: true };
  } catch (err) {
    // Only the catalog code leaves the process — never the driver's message.
    checks.db = { ok: false, code: toAppError(err, { operation: "health check: database" }).code };
  }

  if (db) {
    try {
      const rows = await db.select({ c: count() }).from(generationJobs).where(eq(generationJobs.status, "QUEUED"));
      queued = Number(rows[0]?.c ?? 0);
      checks.queue = { ok: true };
    } catch (err) {
      checks.queue = { ok: false, code: toAppError(err, { operation: "health check: job queue", table: "generation_jobs" }).code };
    }
  } else {
    checks.queue = { ok: false, code: checks.db.code };
  }

  const ok = checks.db.ok && checks.queue.ok;
  const body: Record<string, unknown> = {
    ok,
    success: ok,
    status: ok ? "healthy" : "degraded",
    checks,
    latencyMs: Date.now() - started,
    requestId: ctx.requestId,
  };
  if (isAdmin) {
    if (db) {
      try {
        const row = await db.select().from(adminSettings).where(eq(adminSettings.key, "ai_config_version")).limit(1);
        configVersion = (row[0]?.value as any)?.version ?? null;
      } catch { /* optional */ }
    }
    body.dbKind = dbKind();
    body.configVersion = configVersion;
    body.queued = queued;
  }
  // 503 tells load balancers and uptime monitors that the instance is not ready.
  return NextResponse.json(body, {
    status: ok ? 200 : 503,
    headers: { "x-request-id": ctx.requestId, "Cache-Control": "no-store" },
  });
}, { allowAnonymous: true, operation: "health check" });
