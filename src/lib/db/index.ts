/**
 * Database client.
 *
 * - Production: Real PostgreSQL via `postgres` connection string (DATABASE_URL).
 * - Local dev / tests: embedded PGlite (https://pglite.dev) when DATABASE_URL is unset.
 *
 * The app must never silently fall back to PGlite in a production deploy — production
 * without DATABASE_URL raises a precise, actionable error (see getDb).
 *
 * Every database failure is classified through `@/lib/errors` so that callers receive
 * the actual cause (connection refused, invalid credentials, missing table, pending
 * migration, duplicate key, …) instead of a generic failure.
 */
import path from "node:path";

import * as schema from "./schema";
import { AppError, classifyDatabaseError, toAppError } from "@/lib/errors";
import { log } from "@/lib/logging";

export { schema };

type DrizzleDb = any; // union of node-postgres and pglite drivers; both implement the same API

let _db: DrizzleDb | null = null;
let _kind: "postgres" | "pglite" | null = null;
let _pool: any | null = null;

function isProduction() {
  return process.env.NODE_ENV === "production";
}

function validateDatabaseUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AppError({
      code: "DB_URL_INVALID",
      message: "DATABASE_URL is not a valid PostgreSQL connection string. Expected a value such as postgres://user:password@host:5432/database.",
      action: "Correct DATABASE_URL in your deployment environment and restart the application.",
      meta: { dbUrlScheme: url.split(":")[0]?.slice(0, 20) ?? null },
    });
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new AppError({
      code: "DB_URL_INVALID",
      message: `DATABASE_URL uses the unsupported scheme "${parsed.protocol.replace(":", "")}". Taleora requires a PostgreSQL connection string (postgres:// or postgresql://).`,
      action: "Set DATABASE_URL to a PostgreSQL connection string and restart the application.",
      meta: { dbUrlScheme: parsed.protocol.replace(":", "") },
    });
  }
  if (!parsed.hostname) {
    throw new AppError({
      code: "DB_URL_INVALID",
      message: "DATABASE_URL does not contain a database host name, so Taleora cannot connect to PostgreSQL.",
      action: "Set DATABASE_URL to a value such as postgres://user:password@host:5432/database and restart the application.",
    });
  }
}

async function createDb(): Promise<{ db: DrizzleDb; kind: "postgres" | "pglite" }> {
  const url = process.env.DATABASE_URL;
  if (url) {
    validateDatabaseUrl(url);
    // Real Postgres via pg Pool
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const isLocal = url.includes("localhost") || url.includes("127.0.0.1");
    const pool = new Pool({
      connectionString: url,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    // An idle client can fail (network blip, server restart). Without a listener the
    // pool emits an unhandled 'error' event that crashes the process.
    pool.on("error", (err: unknown) => {
      const classified = classifyDatabaseError(err, { operation: "maintaining an idle database connection" });
      log.error("idle database client error", {
        code: classified.code,
        message: classified.message,
        referenceId: classified.referenceId,
        sqlState: classified.meta.sqlState ?? null,
      });
    });
    _pool = pool;
    return { db: drizzle(pool, { schema }), kind: "postgres" };
  }

  if (isProduction()) {
    throw new AppError({
      code: "DB_URL_MISSING",
      message: "Taleora is not connected to a database because DATABASE_URL is not configured. Every feature that reads or writes data is unavailable until this is fixed.",
      action: "Add DATABASE_URL (a PostgreSQL connection string) to your deployment environment and restart the application.",
      meta: { environment: process.env.NODE_ENV, vercelEnv: process.env.VERCEL_ENV ?? null },
    });
  }

  // Local dev / tests: embedded PGlite
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const dataDir = process.env.PGLITE_DATA_DIR ?? path.join(process.cwd(), ".local", "pglite");
  if (process.env.PGLITE_IN_MEMORY === "true") {
    const client = new PGlite({ dataDir: undefined } as any);
    return { db: drizzle(client, { schema }), kind: "pglite" };
  }
  const fs = await import("node:fs");
  fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  const client = new PGlite({ dataDir });
  const db = drizzle(client, { schema });
  return { db, kind: "pglite" };
}

export async function getDb(): Promise<DrizzleDb> {
  if (_db) return _db;
  try {
    const { db, kind } = await createDb();
    _db = db;
    _kind = kind;
    return db;
  } catch (err) {
    // Classify driver / URL failures precisely; keep AppErrors as they are.
    throw err instanceof AppError ? err : toAppError(err, { operation: "connecting to the database", dbOperation: "connect" });
  }
}

/** Synchronous type helper for callers that already awaited getDb once. */
export function db(): DrizzleDb {
  if (!_db) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Taleora tried to use the database before the connection was initialized.",
      action: "This is a server-side defect. Share the reference ID with support.",
      meta: { dbOperation: "db() before getDb()" },
    });
  }
  return _db;
}

export function dbKind(): "postgres" | "pglite" | null {
  return _kind;
}

/** The underlying pg Pool (null for PGlite). Used by the health checks. */
export function dbPool(): any | null {
  return _pool;
}

export async function closeDb() {
  if (!_db) return;
  const kind = _kind;
  try {
    if (kind === "postgres" && (_db as any).$client?.end) {
      await (_db as any).$client.end();
    }
  } catch (err) {
    log.warn("closing the database connection failed", { err: String(err) });
  }
  _db = null;
  _kind = null;
  _pool = null;
}

/**
 * Run a database operation and classify any failure with the operation's context, so
 * the resulting error names the actual cause and the operation that failed.
 *
 *   const rows = await withDbErrors("loading the user for sign-in", () => db.select()…);
 */
export async function withDbErrors<T>(
  operation: string,
  fn: () => Promise<T>,
  opts: { table?: string; dbOperation?: string } = {}
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw classifyDatabaseError(err, { operation, table: opts.table, dbOperation: opts.dbOperation ?? operation });
  }
}

// ─── Migrations ─────────────────────────────────────────────────────────────

export const migrationsFolder = "./drizzle/migrations";

export async function runMigrations() {
  try {
    const dbInstance = await getDb();
    const kind = _kind;
    const path = getMigrationsPath();
    if (kind === "postgres") {
      const { migrate } = await import("drizzle-orm/node-postgres/migrator");
      await migrate(dbInstance, { migrationsFolder: path });
    } else {
      const { migrate } = await import("drizzle-orm/pglite/migrator");
      await migrate(dbInstance as any, { migrationsFolder: path });
    }
  } catch (err) {
    if (err instanceof AppError && err.code !== "DB_QUERY_FAILED") throw err;
    const classified = err instanceof AppError ? err : classifyDatabaseError(err, { operation: "applying database migrations", dbOperation: "migrate" });
    // A failed migration is its own category: the schema is in an unknown state.
    throw classified.reclassify("DB_MIGRATION_FAILED", {
      message: "The database migrations could not be applied, so the schema may be incomplete.",
      meta: { migrationError: classified.message, originalCode: classified.code },
    });
  }
}

function getMigrationsPath() {
  // Resolve relative to the repo root at call time. (fileURLToPath(import.meta.url)
  // breaks under the Next.js RSC webpack bundle when PGlite internally uses URL instances.)
  return path.join(process.cwd(), "drizzle", "migrations");
}

/** Test helper: resets the singleton (used by vitest beforeEach). */
export function resetDbSingleton() {
  _db = null;
  _kind = null;
  _pool = null;
}
