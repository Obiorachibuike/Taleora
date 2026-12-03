/**
 * Authentication service: registration, sign-in, password change and account deletion.
 *
 * Every failure mode has its own error code and an actionable message:
 *   - email already registered / invalid email / weak password / missing fields
 *   - password hashing failure / database insertion failure / session creation failure
 *   - incorrect credentials / suspended or deleted account / corrupt password hash
 *
 * Security note on sign-in: by default the response does not reveal whether an email
 * address is registered or whether only the password was wrong (account enumeration).
 * The precise reason is recorded in the server log with the request's reference ID.
 * Set AUTH_REVEAL_LOGIN_FAILURE_REASON=true to return the specific message instead.
 */
import { eq, and, isNull } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { users, sessions, creditAccounts, creditTransactions, plans, subscriptions } from "@/lib/db/schema";
import type { User } from "@/lib/db/schema";
import { hashPassword, verifyPasswordDetailed, validatePasswordStrength } from "./password";
import { createSession } from "./session";
import { rateLimit } from "@/lib/security/rate-limit";
import { sendVerificationEmail } from "./verification";
import { log } from "@/lib/logging";
import { appError, classifyDatabaseError, isAppError } from "@/lib/errors";
import type { EmailSendResult } from "./email";

const FREE_PLAN_CODE = "free";
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const REVEAL_LOGIN_FAILURE_REASON = process.env.AUTH_REVEAL_LOGIN_FAILURE_REASON === "true";

function retryAfterSeconds(resetAt: number): number {
  return Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
}

export interface RegisterResult {
  user: User;
  sessionToken: string;
  /** Result of sending the verification email (never throws). */
  emailVerification: EmailSendResult;
  /** True when the free plan could not be granted because it is missing from the database. */
  planMissing: boolean;
}

/** Register a new user; sends a verification email; creates the free account. Returns user + session token. */
export async function registerUser(input: {
  email: string;
  name: string;
  password: string;
  meta?: { ipAddress?: string | null; userAgent?: string | null };
}): Promise<RegisterResult> {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";

  const missing: string[] = [];
  if (!email) missing.push("email");
  if (!name) missing.push("name");
  if (!password) missing.push("password");
  if (missing.length > 0) {
    throw appError("MISSING_REQUIRED_FIELD", {
      message: `The following required field${missing.length === 1 ? " is" : "s are"} missing: ${missing.join(", ")}.`,
      details: { fields: missing.map((field) => ({ field, message: `${field} is required.` })) },
      meta: { operation: "user registration" },
    });
  }
  if (!EMAIL_RE.test(email) || email.length > 320) {
    throw appError("AUTH_EMAIL_INVALID", { meta: { operation: "user registration" } });
  }
  if (name.length > 120) {
    throw appError("AUTH_NAME_INVALID", { meta: { operation: "user registration" } });
  }
  const strength = validatePasswordStrength(password);
  if (!strength.ok) {
    throw appError("AUTH_PASSWORD_WEAK", {
      message: strength.issues.join(" "),
      details: { fields: [{ field: "password", message: strength.message ?? strength.issues[0] ?? "Password is too weak." }] },
      meta: { operation: "user registration", unmetRequirements: strength.issues },
    });
  }

  const limit = rateLimit(`register:${email}`, 5, 60 * 60 * 1000);
  if (!limit.allowed) {
    throw appError("AUTH_RATE_LIMITED", {
      message: "Too many registration attempts were made for this email address in the last hour, so this request was blocked.",
      action: `Wait about ${Math.ceil(retryAfterSeconds(limit.resetAt) / 60)} minute(s) before trying again, or sign in if you already have an account.`,
      details: { retryAfterSeconds: retryAfterSeconds(limit.resetAt), limit: limit.limit },
      meta: { operation: "user registration", rateLimitKey: "register" },
    });
  }

  const db = await getDb();

  const existing = await db.select({ id: users.id }).from(users).where(and(eq(users.email, email), isNull(users.deletedAt))).limit(1);
  if (existing.length > 0) {
    throw appError("AUTH_EMAIL_ALREADY_REGISTERED", { meta: { operation: "user registration" } });
  }

  const passwordHash = await hashPassword(password);

  // Create the user, the credit account and the subscription atomically so a failure
  // can never leave a registered account without its plan (or a half-created account).
  let user: User;
  let planMissing = false;
  try {
    const planRows = await db.select().from(plans).where(eq(plans.code, FREE_PLAN_CODE)).limit(1);
    const plan = planRows[0];
    planMissing = !plan;

    user = await db.transaction(async (tx: any) => {
      const [created] = await tx.insert(users).values({
        id: crypto.randomUUID(),
        email,
        name: name.slice(0, 120),
        passwordHash,
        role: "USER",
        status: "ACTIVE",
      }).returning();

      if (plan) {
        await tx.insert(creditAccounts).values({
          id: crypto.randomUUID(),
          userId: created.id,
          balance: plan.generationCredits,
        });
        await tx.insert(creditTransactions).values({
          id: crypto.randomUUID(),
          userId: created.id,
          amount: plan.generationCredits,
          type: "grant",
          reason: "free-plan-signup",
        });
        await tx.insert(subscriptions).values({
          id: crypto.randomUUID(),
          userId: created.id,
          planId: plan.id,
          status: "active",
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + plan.durationDays * 24 * 60 * 60 * 1000),
          provider: "manual",
        });
      }
      return created as User;
    });
  } catch (err) {
    if (isAppError(err)) throw err;
    const dbErr = classifyDatabaseError(err, { operation: "creating the user account", table: "users", dbOperation: "users.insert" });
    // A unique violation here means another request registered the same email first.
    if (dbErr.code === "DB_DUPLICATE_KEY") {
      throw appError("AUTH_EMAIL_ALREADY_REGISTERED", { meta: { operation: "user registration", constraint: dbErr.meta.constraint ?? null } });
    }
    throw appError("AUTH_USER_INSERT_FAILED", {
      cause: err,
      meta: {
        operation: "user registration",
        dbErrorCode: dbErr.code,
        dbErrorMessage: dbErr.message,
        sqlState: dbErr.meta.sqlState ?? null,
        table: dbErr.meta.table ?? null,
      },
    });
  }

  if (planMissing) {
    log.error("free plan missing — user created without a plan or credits", {
      userId: user.id,
      fix: "Run `npm run seed` to create the default plans.",
    });
  }

  // Email delivery must never fail registration: report the outcome instead.
  let emailVerification: EmailSendResult;
  try {
    emailVerification = await sendVerificationEmail(user.email, user.name, "verify");
  } catch (err) {
    const emailErr = isAppError(err) ? err : appError("EMAIL_DELIVERY_FAILED", { cause: err });
    log.error("verification email could not be prepared", { userId: user.id, code: emailErr.code, referenceId: emailErr.referenceId });
    emailVerification = { delivered: false, provider: "local-log", error: emailErr };
  }
  if (!emailVerification.delivered) {
    log.warn("verification email was not delivered", {
      userId: user.id,
      code: emailVerification.error?.code ?? null,
      referenceId: emailVerification.error?.referenceId ?? null,
    });
  }

  const { token } = await createSession(user.id, { userAgent: input.meta?.userAgent ?? null, ipAddress: input.meta?.ipAddress ?? null });
  return { user, sessionToken: token, emailVerification, planMissing };
}

export async function loginUser(input: {
  email: string;
  password: string;
  meta?: { ipAddress?: string | null; userAgent?: string | null };
}): Promise<{ user: User; sessionToken: string } & { rememberMe?: boolean }> {
  const email = typeof input.email === "string" ? input.email.toLowerCase().trim() : "";
  const password = typeof input.password === "string" ? input.password : "";

  if (!email || !password) {
    const missing = [!email && "email", !password && "password"].filter(Boolean) as string[];
    throw appError("MISSING_REQUIRED_FIELD", {
      message: `The following required field${missing.length === 1 ? " is" : "s are"} missing: ${missing.join(", ")}.`,
      details: { fields: missing.map((field) => ({ field, message: `${field} is required.` })) },
      meta: { operation: "sign-in" },
    });
  }

  const limit = rateLimit(`login:${email}`, 10, 10 * 60 * 1000);
  if (!limit.allowed) {
    throw appError("AUTH_RATE_LIMITED", {
      message: "Too many sign-in attempts were made for this email address, so this request was blocked.",
      action: `Wait about ${Math.ceil(retryAfterSeconds(limit.resetAt) / 60)} minute(s) before trying again, or reset your password.`,
      details: { retryAfterSeconds: retryAfterSeconds(limit.resetAt), limit: limit.limit },
      meta: { operation: "sign-in", rateLimitKey: "login" },
    });
  }

  const db = await getDb();
  const rows = await db.select().from(users).where(and(eq(users.email, email), isNull(users.deletedAt))).limit(1);
  const user = rows[0];

  // The specific reason is logged server-side; the client sees one message unless the
  // operator opted in to detailed sign-in failures.
  const invalid = (reason: string) => {
    log.warn("sign-in failed", { reason, emailDomain: email.split("@")[1] ?? null });
    if (REVEAL_LOGIN_FAILURE_REASON && reason === "account_not_found") {
      return appError("AUTH_ACCOUNT_NOT_FOUND", { meta: { operation: "sign-in", reason } });
    }
    return appError("AUTH_INVALID_CREDENTIALS", {
      action: reason === "account_not_found" || reason === "no_password_set"
        ? "Check the email address. If you have not created an account yet, register first."
        : "Check the email address and password, or reset your password if you have forgotten it.",
      meta: { operation: "sign-in", reason },
    });
  };

  if (!user) throw invalid("account_not_found");
  if (!user.passwordHash) throw invalid("no_password_set");

  const verification = await verifyPasswordDetailed(password, user.passwordHash);
  if (verification.error) {
    // The stored hash is unusable — a server-side data problem, not a wrong password.
    throw appError("AUTH_PASSWORD_VERIFICATION_FAILED", {
      meta: {
        operation: "sign-in",
        userId: user.id,
        internalMessage: verification.error instanceof Error ? verification.error.message : String(verification.error),
      },
      cause: verification.error,
    });
  }
  if (!verification.ok) throw invalid("incorrect_password");

  if (user.status === "SUSPENDED") {
    throw appError("AUTH_ACCOUNT_SUSPENDED", { meta: { operation: "sign-in", userId: user.id } });
  }
  if (user.status === "DELETED") {
    throw appError("AUTH_ACCOUNT_DELETED", { meta: { operation: "sign-in", userId: user.id } });
  }
  if (user.status !== "ACTIVE") {
    throw appError("AUTH_ACCOUNT_SUSPENDED", {
      message: `This account cannot sign in because its status is "${user.status}".`,
      meta: { operation: "sign-in", userId: user.id, accountStatus: user.status },
    });
  }

  const { token } = await createSession(user.id, { userAgent: input.meta?.userAgent ?? null, ipAddress: input.meta?.ipAddress ?? null });
  return { user, sessionToken: token };
}

export async function changePassword(userId: string, currentPassword: string, newPassword: string) {
  const strength = validatePasswordStrength(newPassword);
  if (!strength.ok) {
    throw appError("AUTH_PASSWORD_WEAK", {
      message: strength.issues.join(" "),
      details: { fields: [{ field: "newPassword", message: strength.message ?? strength.issues[0] ?? "Password is too weak." }] },
      meta: { operation: "password change", userId },
    });
  }
  const db = await getDb();
  const rows = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, userId)).limit(1);
  const user = rows[0];
  if (!user) throw appError("USER_NOT_FOUND", { meta: { operation: "password change", userId } });
  if (!user.passwordHash) {
    throw appError("AUTH_PASSWORD_CHANGE_UNAVAILABLE", { meta: { operation: "password change", userId } });
  }
  const verification = await verifyPasswordDetailed(currentPassword, user.passwordHash);
  if (verification.error) {
    throw appError("AUTH_PASSWORD_VERIFICATION_FAILED", {
      meta: { operation: "password change", userId, internalMessage: verification.error instanceof Error ? verification.error.message : String(verification.error) },
      cause: verification.error,
    });
  }
  if (!verification.ok) {
    throw appError("AUTH_CURRENT_PASSWORD_INCORRECT", { meta: { operation: "password change", userId } });
  }
  await db.update(users).set({ passwordHash: await hashPassword(newPassword) }).where(eq(users.id, userId));
  // invalidate other sessions
  await db.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
}

export async function deleteAccount(userId: string, password: string) {
  const db = await getDb();
  const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = rows[0];
  if (!user) throw appError("USER_NOT_FOUND", { meta: { operation: "account deletion", userId } });
  if (user.passwordHash) {
    if (!password) {
      throw appError("MISSING_REQUIRED_FIELD", {
        message: "The password is required to confirm account deletion.",
        details: { fields: [{ field: "password", message: "password is required." }] },
        meta: { operation: "account deletion", userId },
      });
    }
    const verification = await verifyPasswordDetailed(password, user.passwordHash);
    if (verification.error) {
      throw appError("AUTH_PASSWORD_VERIFICATION_FAILED", {
        meta: { operation: "account deletion", userId, internalMessage: verification.error instanceof Error ? verification.error.message : String(verification.error) },
        cause: verification.error,
      });
    }
    if (!verification.ok) {
      throw appError("AUTH_PASSWORD_REQUIRED", { meta: { operation: "account deletion", userId } });
    }
  }
  const now = new Date();
  await db.update(users).set({ status: "DELETED", deletedAt: now, passwordHash: null }).where(eq(users.id, userId));
  await db.update(sessions).set({ revokedAt: now }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
}

export async function grantFreePlan(userId: string) {
  const db = await getDb();
  const planRows = await db.select().from(plans).where(eq(plans.code, FREE_PLAN_CODE)).limit(1);
  const plan = planRows[0];
  if (!plan) {
    throw appError("FREE_PLAN_MISSING", { meta: { operation: "granting the free plan", userId, planCode: FREE_PLAN_CODE } });
  }
  const existing = await db.select().from(creditAccounts).where(eq(creditAccounts.userId, userId)).limit(1);
  if (existing.length === 0) {
    await db.insert(creditAccounts).values({ id: crypto.randomUUID(), userId, balance: plan.generationCredits });
  }
  const subs = await db.select().from(subscriptions).where(and(eq(subscriptions.userId, userId), eq(subscriptions.status, "active"))).limit(1);
  if (subs.length === 0) {
    await db.insert(subscriptions).values({
      id: crypto.randomUUID(),
      userId,
      planId: plan.id,
      status: "active",
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(Date.now() + plan.durationDays * 24 * 60 * 60 * 1000),
      provider: "manual",
    });
  }
}
