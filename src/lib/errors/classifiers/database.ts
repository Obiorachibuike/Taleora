/**
 * PostgreSQL / Drizzle ORM error classification.
 *
 * Every database failure is classified from the driver's SQLSTATE code (or the
 * operating-system error for connection failures) so that the user is told what
 * actually went wrong — a missing table is never reported as a connection failure,
 * and a connection failure is never reported as a generic 500.
 *
 * This module is pure: it never imports the database client, so it can be used from
 * anywhere (including the request boundary) without creating import cycles.
 */
import { AppError } from "../app-error";
import type { ErrorCode } from "../catalog";

export interface PgLikeError {
  name?: string;
  message?: string;
  code?: string | number;
  errno?: string | number;
  syscall?: string;
  severity?: string;
  detail?: string;
  hint?: string;
  table?: string;
  column?: string;
  constraint?: string;
  schema?: string;
  routine?: string;
  address?: string;
  port?: number;
  cause?: unknown;
  [key: string]: unknown;
}

export interface DbErrorContext {
  /** Human description of the operation, e.g. "user registration". */
  operation?: string;
  /** Logical table being accessed, when the caller knows it. */
  table?: string;
  /** Machine-readable operation label for logs, e.g. "users.select". */
  dbOperation?: string;
}

/** Network / OS-level failures raised by the pg driver before a query can run. */
const NETWORK_CODES: Record<string, ErrorCode> = {
  ECONNREFUSED: "DB_CONNECTION_FAILED",
  ECONNRESET: "DB_CONNECTION_FAILED",
  EHOSTUNREACH: "DB_CONNECTION_FAILED",
  ENETUNREACH: "DB_CONNECTION_FAILED",
  EAI_AGAIN: "DB_CONNECTION_FAILED",
  ENOTFOUND: "DB_CONNECTION_FAILED",
  EPIPE: "DB_CONNECTION_FAILED",
  ETIMEDOUT: "DB_CONNECTION_TIMEOUT",
  ETIMEDOUT_ALT: "DB_CONNECTION_TIMEOUT",
};

/** PostgreSQL SQLSTATE classes and codes we classify explicitly. */
const SQLSTATE_CODES: Record<string, ErrorCode> = {
  // Class 08 — connection exception
  "08000": "DB_CONNECTION_FAILED",
  "08001": "DB_CONNECTION_FAILED",
  "08002": "DB_CONNECTION_FAILED",
  "08003": "DB_CONNECTION_FAILED",
  "08004": "DB_CONNECTION_FAILED",
  "08006": "DB_CONNECTION_FAILED",
  "08001_timeout": "DB_CONNECTION_TIMEOUT",
  // Class 28 — invalid authorization specification
  "28000": "DB_AUTH_FAILED",
  "28P01": "DB_AUTH_FAILED",
  // Class 3D — invalid catalog name (database does not exist)
  "3D000": "DB_NOT_FOUND",
  // Class 42 — syntax error or access rule violation
  "42601": "DB_INVALID_QUERY",
  "42602": "DB_INVALID_QUERY",
  "42622": "DB_INVALID_QUERY",
  "42P01": "DB_TABLE_MISSING", // undefined_table
  "42P02": "DB_INVALID_QUERY", // undefined_parameter
  "42P03": "DB_INVALID_QUERY", // duplicate_cursor
  "42P04": "DB_INVALID_QUERY", // duplicate_database
  "42P05": "DB_INVALID_QUERY", // duplicate_prepared_statement
  "42P06": "DB_INVALID_QUERY", // duplicate_schema
  "42P07": "DB_DUPLICATE_KEY", // duplicate_table
  "42703": "DB_COLUMN_MISSING", // undefined_column
  "42704": "DB_INVALID_QUERY", // undefined_object
  "42710": "DB_INVALID_QUERY", // duplicate_object
  "42804": "DB_INVALID_QUERY", // datatype_mismatch
  "42883": "DB_INVALID_QUERY", // undefined_function
  "42P17": "DB_INVALID_QUERY", // infinite_recursion
  "42501": "DB_PERMISSION_DENIED", // insufficient_privilege
  // Class 22 — data exception
  "22001": "DB_CHECK_VIOLATION", // string_data_right_truncation
  "22003": "DB_CHECK_VIOLATION", // numeric_value_out_of_range
  "22P02": "DB_CHECK_VIOLATION", // invalid_text_representation
  "22P03": "DB_CHECK_VIOLATION", // invalid_binary_representation
  // Class 23 — integrity constraint violation
  "23000": "DB_FOREIGN_KEY_VIOLATION",
  "23502": "DB_NOT_NULL_VIOLATION",
  "23503": "DB_FOREIGN_KEY_VIOLATION",
  "23505": "DB_DUPLICATE_KEY",
  "23514": "DB_CHECK_VIOLATION",
  "23P01": "DB_FOREIGN_KEY_VIOLATION", // exclusion_violation
  // Class 25 — invalid transaction state
  "25006": "DB_PERMISSION_DENIED", // read_only_sql_transaction
  // Class 40 — transaction rollback
  "40000": "DB_TRANSACTION_FAILED",
  "40001": "DB_TRANSACTION_FAILED", // serialization_failure
  "40002": "DB_TRANSACTION_FAILED",
  "40P01": "DB_TRANSACTION_FAILED", // deadlock_detected
  // Class 53 — insufficient resources
  "53000": "DB_POOL_EXHAUSTED", // insufficient_resources
  "53100": "DB_POOL_EXHAUSTED", // disk_full
  "53200": "DB_POOL_EXHAUSTED", // out_of_memory
  "53300": "DB_POOL_EXHAUSTED", // too_many_connections
  "53400": "DB_POOL_EXHAUSTED", // configuration_limit_exceeded
  // Class 55 — object not in prerequisite state
  "55000": "DB_QUERY_FAILED",
  "55006": "DB_QUERY_FAILED", // object_in_use
  // Class 57 — operator intervention
  "57014": "DB_QUERY_FAILED", // query_canceled (statement timeout)
  "57P01": "DB_CONNECTION_FAILED", // admin_shutdown
  "57P02": "DB_CONNECTION_FAILED", // crash_shutdown
  "57P03": "DB_CONNECTION_FAILED", // cannot_connect_now
  "57P04": "DB_CONNECTION_FAILED", // database_dropped
  // Class 58 — system error
  "58000": "DB_CONNECTION_FAILED",
  "58030": "DB_CONNECTION_FAILED", // io_error
  // Class XX — internal error
  XX000: "DB_ERROR",
  XX001: "DB_ERROR",
  XX002: "DB_ERROR",
};

const SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const DRIVER_ERROR_NAMES = new Set(["PostgresError", "DatabaseError", "PgError", "DrizzleError", "TransactionRollbackError", "PoolError"]);

function asObject(err: unknown): PgLikeError | null {
  return err !== null && typeof err === "object" ? (err as PgLikeError) : null;
}

/** Walk the `cause` chain and return the deepest driver-level error. */
export function findDriverError(err: unknown, maxDepth = 8): PgLikeError | null {
  let current = asObject(err);
  let best: PgLikeError | null = null;
  const seen = new Set<object>();
  for (let depth = 0; current && depth < maxDepth; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    if (looksLikeDriverError(current)) best = current;
    current = asObject(current.cause);
  }
  return best;
}

function looksLikeDriverError(e: PgLikeError): boolean {
  if (typeof e.name === "string" && DRIVER_ERROR_NAMES.has(e.name)) return true;
  if (typeof e.code === "string" && (SQLSTATE_RE.test(e.code) || e.code in NETWORK_CODES)) return true;
  if (typeof e.severity === "string" && typeof e.message === "string") return true; // pg DatabaseError shape
  // Network syscalls used by the pg driver (connect / DNS lookup) with a known OS error code.
  // File-system errors also carry `syscall` + `code` (open/read/write + ENOENT/EACCES/…),
  // so they must not be mistaken for driver errors.
  if (typeof e.syscall === "string" && (e.syscall === "connect" || e.syscall === "getaddrinfo") && typeof e.code === "string" && e.code in NETWORK_CODES) return true;
  return false;
}

/** True when the error (or any cause) came from the database driver or Drizzle. */
export function isDatabaseError(err: unknown): boolean {
  const e = asObject(err);
  if (!e) return false;
  if (findDriverError(err)) return true;
  if (typeof e.message === "string" && /Failed query:/i.test(e.message)) return true;
  return false;
}

/** Extract the SQLSTATE (or OS error code) from a driver error. */
export function sqlStateOf(err: unknown): string | null {
  const driver = findDriverError(err) ?? asObject(err);
  if (!driver) return null;
  if (typeof driver.code === "string") return driver.code;
  if (typeof driver.code === "number") return String(driver.code);
  return null;
}

function messageOf(err: unknown): string {
  const driver = findDriverError(err) ?? asObject(err);
  const own = asObject(err);
  const candidates = [driver?.message, own?.message];
  for (const c of candidates) if (typeof c === "string" && c.trim()) return c;
  return String(err);
}

function extractRelation(message: string): string | null {
  const m = /relation\s+"?([A-Za-z0-9_."]+)"?\s+does not exist/i.exec(message);
  if (m) return m[1].replace(/^"|"$/g, "");
  const t = /table\s+"?([A-Za-z0-9_."]+)"?\s+does not exist/i.exec(message);
  if (t) return t[1].replace(/^"|"$/g, "");
  return null;
}

function extractColumn(message: string): string | null {
  const m = /column\s+"?([A-Za-z0-9_."]+)"?\s+does not exist/i.exec(message);
  return m ? m[1].replace(/^"|"$/g, "") : null;
}

function isConnectionTimeoutMessage(message: string): boolean {
  return /timeout expired|connection timeout|terminated due to connection timeout|ETIMEDOUT|server closed the connection unexpectedly|Connection terminated unexpectedly/i.test(message);
}

function isPoolExhaustedMessage(message: string): boolean {
  return /timeout exceeded when trying to connect|remaining connection slots are reserved|too many clients already|sorry, too many clients/i.test(message);
}

function isConnectionFailureMessage(message: string): boolean {
  return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNRESET|Client has encountered a connection error|Connection terminated|server closed the connection|terminating connection due to administrator command|the database system is (starting up|shutting down|in recovery)/i.test(message);
}

/**
 * Classify a database error into an AppError with the precise cause, the right HTTP
 * status and an actionable message.
 */
export function classifyDatabaseError(err: unknown, ctx: DbErrorContext = {}): AppError {
  const driver = findDriverError(err);
  const state = sqlStateOf(err);
  const message = messageOf(err);
  const table = (typeof driver?.table === "string" && driver.table) || ctx.table || extractRelation(message);
  const column = (typeof driver?.column === "string" && driver.column) || extractColumn(message);
  const constraint = typeof driver?.constraint === "string" ? driver.constraint : undefined;

  let code: ErrorCode | null = null;

  if (state && typeof state === "string") {
    if (SQLSTATE_RE.test(state)) {
      code = SQLSTATE_CODES[state] ?? null;
      if (state === "57014" && /timeout/i.test(message)) code = "DB_CONNECTION_TIMEOUT";
    } else if (state in NETWORK_CODES) {
      code = NETWORK_CODES[state];
    }
  }

  // Message-based refinements for failures that have no SQLSTATE.
  if (!code || code === "DB_ERROR" || code === "DB_QUERY_FAILED") {
    if (isPoolExhaustedMessage(message)) code = "DB_POOL_EXHAUSTED";
    else if (isConnectionTimeoutMessage(message)) code = "DB_CONNECTION_TIMEOUT";
    else if (isConnectionFailureMessage(message)) code = "DB_CONNECTION_FAILED";
  }
  if (!code) code = "DB_ERROR";

  const meta: Record<string, unknown> = {
    dbError: true,
    dbOperation: ctx.dbOperation ?? ctx.operation ?? null,
    sqlState: state ?? null,
    pgSeverity: typeof driver?.severity === "string" ? driver.severity : null,
    pgDetail: typeof driver?.detail === "string" ? driver.detail : null,
    pgHint: typeof driver?.hint === "string" ? driver.hint : null,
    pgRoutine: typeof driver?.routine === "string" ? driver.routine : null,
    table: table ?? null,
    column: column ?? null,
    constraint: constraint ?? null,
    driverErrorName: typeof driver?.name === "string" ? driver.name : null,
    syscall: typeof driver?.syscall === "string" ? driver.syscall : null,
    // Host/port are infrastructure details: server logs only.
    dbAddress: typeof driver?.address === "string" ? driver.address : null,
    dbPort: typeof driver?.port === "number" ? driver.port : null,
    internalMessage: message,
  };

  const init: ConstructorParameters<typeof AppError>[0] = { code, meta, cause: err };

  switch (code) {
    case "DB_TABLE_MISSING": {
      const t = table ?? "required";
      init.message = `Taleora cannot access the ${t} table because it does not exist in the configured database. Verify that the correct database is selected and all migrations have been applied.`;
      break;
    }
    case "DB_COLUMN_MISSING": {
      const c = column ?? "required";
      init.message = `The database schema does not match the application: the column "${c}" is missing${table ? ` in the ${table} table` : ""}. Apply the pending database migrations before retrying this operation.`;
      break;
    }
    case "DB_CONNECTION_FAILED": {
      if (state === "ENOTFOUND" || /getaddrinfo|ENOTFOUND|EAI_AGAIN/i.test(message)) {
        init.message = "Taleora could not resolve the PostgreSQL host name in DATABASE_URL, so no database connection could be established.";
        init.action = "Correct the host name in DATABASE_URL and verify DNS resolution from this deployment, then restart the application.";
      } else if (state === "ECONNREFUSED") {
        init.message = "Taleora could not establish a PostgreSQL connection. Verify DATABASE_URL, database availability, network access and connection permissions.";
        init.action = "The PostgreSQL server refused the connection. Confirm that it is running and that the host, port and firewall rules in DATABASE_URL allow access from this deployment.";
      } else if (/starting up|in recovery|shutting down/i.test(message)) {
        init.message = "The PostgreSQL server is not accepting connections right now because it is starting up, recovering or shutting down.";
        init.action = "Wait for the database to become available, then try again.";
      } else {
        init.message = "Taleora could not establish a PostgreSQL connection. Verify DATABASE_URL, database availability, network access and connection permissions.";
      }
      break;
    }
    case "DB_NOT_NULL_VIOLATION": {
      const c = column ?? "a required column";
      init.message = `A required database field (${c}) was not provided, so the record could not be saved.`;
      init.action = "This usually indicates a server-side defect. Share the reference ID with support if the problem persists.";
      break;
    }
    case "DB_DUPLICATE_KEY": {
      init.message = "A record with the same unique value already exists, so this operation was not saved.";
      init.action = "Refresh the page and use a different value, or open the existing record instead.";
      break;
    }
    case "DB_FOREIGN_KEY_VIOLATION": {
      init.message = "This operation references a record that does not exist, or a record that is still in use by another record.";
      init.action = "Refresh the page and select an existing item, or remove the dependent records first.";
      break;
    }
    default:
      break;
  }

  return new AppError(init);
}
