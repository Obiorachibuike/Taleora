/**
 * Database diagnostics.
 *
 * When a query fails because a table or column is missing, the next question is
 * always "why?". This module compares the migrations recorded in the database with
 * the migration journal shipped with the application, so the user is told whether:
 *
 *   - no migrations have ever been applied to this database,
 *   - migrations are pending (and which ones), or
 *   - everything is applied but the table is genuinely missing.
 *
 * It also provides a fast connectivity probe used by the health and diagnostics
 * endpoints.
 */
import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { getDb, dbKind } from "./index";
import { AppError, classifyDatabaseError, isAppError } from "@/lib/errors";

export type SchemaState =
  | "ok"
  | "migrations_never_applied"
  | "migrations_pending"
  | "table_missing"
  | "unknown";

export interface SchemaDiagnosis {
  state: SchemaState;
  /** Number of migrations recorded in the database. */
  appliedCount: number;
  /** Number of migrations in the application journal. */
  journalCount: number;
  /** Tags of migrations that have not been applied. */
  pending: string[];
  /** Table checked (when a table was supplied). */
  table: string | null;
  /** Whether the table exists (null when not checked / unknown). */
  tableExists: boolean | null;
  detail: string;
}

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

let cached: { at: number; diagnosis: SchemaDiagnosis } | null = null;
const CACHE_OK_MS = 30_000;
const CACHE_PROBLEM_MS = 5_000;

function readJournal(): JournalEntry[] {
  try {
    const journalPath = path.join(process.cwd(), "drizzle", "migrations", "meta", "_journal.json");
    if (!fs.existsSync(journalPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(journalPath, "utf8")) as { entries?: JournalEntry[] };
    return (parsed.entries ?? []).slice().sort((a, b) => a.when - b.when);
  } catch {
    return [];
  }
}

function rowsOf(result: unknown): any[] {
  const r = result as { rows?: unknown[] } | unknown[] | null;
  if (!r) return [];
  if (Array.isArray(r)) return r;
  return Array.isArray(r.rows) ? r.rows : [];
}

const SAFE_IDENT_RE = /^[a-z_][a-z0-9_]*$/;

/** Compare the database's migration state with the application journal. */
export async function diagnoseSchema(opts: { table?: string; bypassCache?: boolean } = {}): Promise<SchemaDiagnosis> {
  const table = opts.table && SAFE_IDENT_RE.test(opts.table) ? opts.table : null;
  if (!opts.bypassCache && cached && Date.now() - cached.at < (cached.diagnosis.state === "ok" ? CACHE_OK_MS : CACHE_PROBLEM_MS)) {
    return cached.diagnosis;
  }

  const journal = readJournal();
  const base: SchemaDiagnosis = {
    state: "unknown",
    appliedCount: 0,
    journalCount: journal.length,
    pending: [],
    table,
    tableExists: null,
    detail: "The schema state could not be determined.",
  };

  try {
    const db = await getDb();

    // 1. Has the migration bookkeeping table been created?
    let appliedCount = 0;
    let lastApplied = 0;
    try {
      const res = await db.execute(sql`select count(*)::int as c, coalesce(max(created_at), 0)::bigint as last from drizzle.__drizzle_migrations`);
      const row = rowsOf(res)[0] ?? {};
      appliedCount = Number(row.c ?? 0);
      lastApplied = Number(row.last ?? 0);
    } catch (err) {
      const classified = isAppError(err) ? err : classifyDatabaseError(err, { operation: "reading the migration history", dbOperation: "diagnose" });
      if (classified.code === "DB_TABLE_MISSING" || classified.code === "DB_COLUMN_MISSING") {
        const diagnosis: SchemaDiagnosis = {
          ...base,
          state: "migrations_never_applied",
          appliedCount: 0,
          pending: journal.map((j) => j.tag),
          detail: "No database migrations have been applied to this database (the drizzle migration table does not exist).",
        };
        cached = { at: Date.now(), diagnosis };
        return diagnosis;
      }
      throw err;
    }

    const pending = journal.filter((j) => j.when > lastApplied).map((j) => j.tag);

    // 2. Does the table the caller asked about exist?
    let tableExists: boolean | null = null;
    if (table) {
      try {
        const res = await db.execute(sql`select to_regclass(${`public.${table}`}) as reg`);
        const reg = rowsOf(res)[0]?.reg;
        tableExists = reg !== null && reg !== undefined;
      } catch {
        tableExists = null;
      }
    }

    let state: SchemaState = "ok";
    let detail = "The database schema matches the application.";
    if (pending.length > 0) {
      state = "migrations_pending";
      detail = `${pending.length} migration(s) have not been applied: ${pending.join(", ")}.`;
    } else if (table && tableExists === false) {
      state = "table_missing";
      detail = `All ${journal.length} migration(s) are recorded as applied, but the ${table} table does not exist.`;
    }

    const diagnosis: SchemaDiagnosis = { ...base, state, appliedCount, pending, tableExists, detail };
    cached = { at: Date.now(), diagnosis };
    return diagnosis;
  } catch (err) {
    const classified = isAppError(err) ? err : classifyDatabaseError(err, { operation: "diagnosing the database schema", dbOperation: "diagnose" });
    const diagnosis: SchemaDiagnosis = {
      ...base,
      state: "unknown",
      detail: `The schema state could not be determined: ${classified.message}`,
    };
    cached = { at: Date.now(), diagnosis };
    return diagnosis;
  }
}

/**
 * Refine a classified database error using the live schema state. A "missing table"
 * error becomes a "pending migration" error when the diagnosis shows that migrations
 * have not been applied — which is the actionable root cause.
 */
export async function enrichDatabaseError(err: AppError): Promise<AppError> {
  if (err.code !== "DB_TABLE_MISSING" && err.code !== "DB_COLUMN_MISSING") return err;

  const table = typeof err.meta.table === "string" ? err.meta.table : undefined;
  const diagnosis = await diagnoseSchema({ table });
  const migrationCommand = "npm run db:migrate";

  if (diagnosis.state === "migrations_pending") {
    return err.reclassify("DB_MIGRATION_PENDING", {
      message: `The database schema is outdated. Apply the pending database migrations before retrying this operation.${table ? ` The ${table} table is missing because ${diagnosis.pending.length} migration(s) have not been applied: ${diagnosis.pending.join(", ")}.` : ""}`,
      action: `Run ${migrationCommand} against the database in DATABASE_URL, then try again.`,
      details: { pendingMigrations: diagnosis.pending, table: table ?? null },
      meta: { schemaState: diagnosis.state, appliedMigrations: diagnosis.appliedCount, journalMigrations: diagnosis.journalCount },
    });
  }

  if (diagnosis.state === "migrations_never_applied") {
    return err.reclassify("DB_MIGRATION_PENDING", {
      message: `The database schema has not been created yet: no database migrations have been applied to the configured database${table ? `, so the ${table} table does not exist` : ""}.`,
      action: `Run ${migrationCommand} against the database in DATABASE_URL to create the schema, then try again.`,
      details: { pendingMigrations: diagnosis.pending, table: table ?? null },
      meta: { schemaState: diagnosis.state, appliedMigrations: 0, journalMigrations: diagnosis.journalCount },
    });
  }

  if (diagnosis.state === "table_missing") {
    return err.reclassify("DB_TABLE_MISSING", {
      message: `Taleora cannot access the ${table} table because it does not exist in the configured database, even though the migration history reports that all ${diagnosis.journalCount} migration(s) were applied. The migrations may have been applied to a different database, or the table was dropped.`,
      action: "Verify that DATABASE_URL points to the database the migrations were applied to. If the table was dropped, restore it or re-create the database and run the migrations again.",
      details: { table: table ?? null },
      meta: { schemaState: diagnosis.state, appliedMigrations: diagnosis.appliedCount, journalMigrations: diagnosis.journalCount },
    });
  }

  return err.withMeta({ schemaState: diagnosis.state });
}

export interface DatabaseHealth {
  ok: boolean;
  kind: "postgres" | "pglite" | null;
  latencyMs: number;
  error?: { code: string; message: string; referenceId: string; action?: string };
  schema?: SchemaDiagnosis;
  pool?: { total: number; idle: number; waiting: number } | null;
}

/** Connectivity probe with a classified error. Never throws. */
export async function checkDatabaseHealth(opts: { withSchema?: boolean } = {}): Promise<DatabaseHealth> {
  const started = Date.now();
  try {
    const db = await getDb();
    await db.execute(sql`select 1`);
    const health: DatabaseHealth = { ok: true, kind: dbKind(), latencyMs: Date.now() - started };
    if (opts.withSchema) health.schema = await diagnoseSchema();
    return health;
  } catch (err) {
    const appErr = isAppError(err) ? err : classifyDatabaseError(err, { operation: "the database health check", dbOperation: "health" });
    return {
      ok: false,
      kind: dbKind(),
      latencyMs: Date.now() - started,
      error: { code: appErr.code, message: appErr.message, referenceId: appErr.referenceId, action: appErr.action },
    };
  }
}
