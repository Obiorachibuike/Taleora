/**
 * Entitlements — plan limits and credit accounting.
 *
 * This is the only source of entitlement decisions; the client never receives the raw
 * limits. Every rejection explains the exact limit that was reached and what the user
 * can do about it, and carries the catalog code that fixes the HTTP status
 * (402 for credits, 403 for plan limits).
 */
import { eq, and, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { plans, subscriptions, creditAccounts, creditTransactions, type User } from "@/lib/db/schema";
import { AppError, appError } from "@/lib/errors";
import { log } from "@/lib/logging";

export interface UserEntitlements {
  unlimitedProjects: boolean;
  unlimitedChapters: boolean;
  unlimitedGenerations: boolean;
  unlimitedHumanization: boolean;
  unlimitedExports: boolean;
  availableFeatures: string[];
  planCode: string;
  credits: number;
  humanizationUsedThisCycle: number;
  humanizationLimit: number;
  maxProjects: number;
  maxChapters: number;
  maxManuscriptWords: number;
  exportEnabled: boolean;
  modelAccess: string[];
  isAdmin: boolean;
  role: string;
}

const ADMIN_ROLES = new Set(["ADMIN", "SUPER_ADMIN"]);

/** @deprecated Use AppError with an entitlement code. Kept for existing imports. */
export class EntitlementError extends AppError {
  constructor(message: string, code: string, status = 402) {
    super({ code, message, status });
    this.name = "EntitlementError";
  }
}

/**
 * Compute entitlements server-side from the trusted role + subscription.
 * Admin (ADMIN / SUPER_ADMIN) always bypass ordinary quotas.
 */
export async function getUserEntitlements(user: User): Promise<UserEntitlements> {
  const db = await getDb();
  const isAdmin = ADMIN_ROLES.has(user.role);

  if (isAdmin) {
    return {
      unlimitedProjects: true,
      unlimitedChapters: true,
      unlimitedGenerations: true,
      unlimitedHumanization: true,
      unlimitedExports: true,
      availableFeatures: ["story-generation", "humanize", "characters", "exports", "memory", "publishing", "ai-providers"],
      planCode: "admin",
      credits: -1, // -1 = unlimited, treated specially
      humanizationUsedThisCycle: 0,
      humanizationLimit: -1,
      maxProjects: -1,
      maxChapters: -1,
      maxManuscriptWords: -1,
      exportEnabled: true,
      modelAccess: ["*"],
      isAdmin: true,
      role: user.role,
    };
  }

  const rows = await db.select().from(subscriptions).where(and(eq(subscriptions.userId, user.id), inArray(subscriptions.status, ["trialing", "active", "past_due"]))).limit(1);
  const sub = rows[0];
  if (!sub) {
    // No active subscription: the account runs on the implicit free tier.
    return freeFallback();
  }
  const planRows = await db.select().from(plans).where(eq(plans.id, sub.planId)).limit(1);
  const plan = planRows[0];
  if (!plan) {
    // A subscription pointing at a missing plan is a data-integrity problem. Do not
    // silently grant or deny: fall back to the free tier and record the anomaly.
    log.warn("subscription references a plan that does not exist", { userId: user.id, planId: sub.planId });
    return freeFallback();
  }
  const creditRows = await db.select().from(creditAccounts).where(eq(creditAccounts.userId, user.id)).limit(1);
  const credits = creditRows[0]?.balance ?? 0;

  const features = Array.isArray(plan.features) ? plan.features : [];
  return {
    unlimitedProjects: false,
    unlimitedChapters: false,
    unlimitedGenerations: false,
    unlimitedHumanization: false,
    unlimitedExports: plan.exportEnabled,
    availableFeatures: features,
    planCode: plan.code,
    credits,
    humanizationUsedThisCycle: 0, // tracked via credit_transactions reference counting elsewhere
    humanizationLimit: plan.humanizationLimit,
    maxProjects: plan.maxProjects,
    maxChapters: plan.maxChapters,
    maxManuscriptWords: plan.maxManuscriptWords,
    exportEnabled: plan.exportEnabled,
    modelAccess: Array.isArray(plan.modelAccess) ? plan.modelAccess : [],
    isAdmin: false,
    role: user.role,
  };
}

function freeFallback(): UserEntitlements {
  return {
    unlimitedProjects: false, unlimitedChapters: false, unlimitedGenerations: false,
    unlimitedHumanization: false, unlimitedExports: false,
    availableFeatures: ["story-generation", "humanize"],
    planCode: "free",
    credits: 0,
    humanizationUsedThisCycle: 0,
    humanizationLimit: 5,
    maxProjects: 2,
    maxChapters: 10,
    maxManuscriptWords: 5000,
    exportEnabled: false,
    modelAccess: [],
    isAdmin: false,
    role: "USER",
  };
}

export async function assertCanCreateProject(user: User, existingProjectCount: number) {
  const ent = await getUserEntitlements(user);
  if (ent.unlimitedProjects) return ent;
  if (existingProjectCount >= ent.maxProjects) {
    throw appError("PLAN_LIMIT_REACHED", {
      message: `You already have ${existingProjectCount} project${existingProjectCount === 1 ? "" : "s"}, which is the limit included in your ${ent.planCode} plan (${ent.maxProjects}). This project was not created.`,
      action: "Upgrade your plan to create more projects, or delete an existing project.",
      details: { limit: ent.maxProjects, current: existingProjectCount, planCode: ent.planCode, resource: "projects" },
      meta: { userId: user.id, entitlement: "maxProjects" },
    });
  }
  return ent;
}

export async function assertCanCreateChapter(user: User, existingChapterCount: number) {
  const ent = await getUserEntitlements(user);
  if (ent.unlimitedChapters) return ent;
  if (existingChapterCount >= ent.maxChapters) {
    throw appError("PLAN_LIMIT_REACHED", {
      message: `This project already has ${existingChapterCount} chapter${existingChapterCount === 1 ? "" : "s"}, which is the limit included in your ${ent.planCode} plan (${ent.maxChapters}). This chapter was not created.`,
      action: "Upgrade your plan to add more chapters, or delete an existing chapter.",
      details: { limit: ent.maxChapters, current: existingChapterCount, planCode: ent.planCode, resource: "chapters" },
      meta: { userId: user.id, entitlement: "maxChapters" },
    });
  }
  return ent;
}

export async function assertCreditsFor(user: User, cost: number, reference: string) {
  const ent = await getUserEntitlements(user);
  if (ent.unlimitedGenerations) return ent;
  if (ent.credits < cost) {
    throw appError("INSUFFICIENT_CREDITS", {
      message: `This action needs ${cost} generation credit${cost === 1 ? "" : "s"}, but your account has ${ent.credits}. Nothing was generated.`,
      action: "Upgrade your plan or wait for your credits to renew, then try again.",
      details: { required: cost, available: ent.credits, planCode: ent.planCode, reference },
      meta: { userId: user.id, entitlement: "credits", reference },
    });
  }
  return ent;
}

/**
 * Deduct credits atomically. Returns true if deducted, false for admin/unlimited.
 *
 * The balance is decremented with a conditional UPDATE (`balance >= amount`), so two
 * concurrent generations can never drive the balance below zero or double-spend.
 */
export async function deductCredits(user: User, amount: number, reason: string, reference?: string): Promise<boolean> {
  const ent = await getUserEntitlements(user);
  if (ent.unlimitedGenerations) return false; // admin: never deduct
  if (amount <= 0) return false;
  const db = await getDb();

  const updated = await db
    .update(creditAccounts)
    .set({ balance: sql`${creditAccounts.balance} - ${amount}`, updatedAt: new Date() })
    .where(and(eq(creditAccounts.userId, user.id), sql`${creditAccounts.balance} >= ${amount}`))
    .returning({ balance: creditAccounts.balance });

  if (updated.length === 0) {
    const rows = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.userId, user.id)).limit(1);
    const current = rows[0]?.balance ?? 0;
    throw appError("INSUFFICIENT_CREDITS", {
      message: rows[0]
        ? `This action needs ${amount} generation credit${amount === 1 ? "" : "s"}, but your account has ${current}. Nothing was generated.`
        : "This account has no credit balance record, so no credits could be deducted and nothing was generated.",
      action: rows[0]
        ? "Upgrade your plan or wait for your credits to renew, then try again."
        : "Ask an administrator to restore the credit account for this user.",
      details: { required: amount, available: current, reference: reference ?? null },
      meta: { userId: user.id, entitlement: "credits", reference: reference ?? null, creditAccountMissing: !rows[0] },
    });
  }

  await db.insert(creditTransactions).values({
    id: crypto.randomUUID(),
    userId: user.id,
    amount: -amount,
    type: "debit",
    reason,
    reference: reference ?? null,
  });
  return true;
}

/** Grant credits (e.g. plan renewal bonus). */
export async function grantCredits(user: User, amount: number, reason: string, reference?: string) {
  const db = await getDb();
  const rows = await db.select().from(creditAccounts).where(eq(creditAccounts.userId, user.id)).limit(1);
  if (rows[0]) {
    await db
      .update(creditAccounts)
      .set({ balance: sql`${creditAccounts.balance} + ${amount}`, updatedAt: new Date() })
      .where(eq(creditAccounts.userId, user.id));
  } else {
    await db.insert(creditAccounts).values({ id: crypto.randomUUID(), userId: user.id, balance: amount });
  }
  await db.insert(creditTransactions).values({
    id: crypto.randomUUID(),
    userId: user.id,
    amount,
    type: "grant",
    reason,
    reference: reference ?? null,
  });
}

/** Check the humanization limit for the current billing cycle for a non-admin user. */
export async function assertCanHumanize(user: User) {
  const ent = await getUserEntitlements(user);
  if (ent.unlimitedHumanization) return ent;
  const db = await getDb();
  let cycleStart = new Date();
  const rows = await db.select().from(subscriptions).where(and(eq(subscriptions.userId, user.id), inArray(subscriptions.status, ["trialing", "active", "past_due"]))).limit(1);
  if (rows[0]) cycleStart = rows[0].currentPeriodStart;
  const cntRows = (await db.execute(
    sql`select count(*)::int as c from humanization_jobs where user_id = ${user.id} and created_at >= ${cycleStart}`
  )) as any;
  const used = cntRows?.rows?.[0]?.c ?? cntRows?.[0]?.c ?? 0;
  if (used >= ent.humanizationLimit) {
    throw appError("HUMANIZATION_LIMIT_REACHED", {
      message: `You have already used ${used} of the ${ent.humanizationLimit} humanization job${ent.humanizationLimit === 1 ? "" : "s"} included in your ${ent.planCode} plan for this billing cycle. This request was not started.`,
      action: "Upgrade your plan for a higher humanization limit, or wait for the next billing cycle.",
      details: { limit: ent.humanizationLimit, used, planCode: ent.planCode, cycleStart: cycleStart.toISOString() },
      meta: { userId: user.id, entitlement: "humanizationLimit" },
    });
  }
  return ent;
}
