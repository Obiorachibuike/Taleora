import { describe, it, expect, beforeAll } from "vitest";
import { getDb, runMigrations } from "@/lib/db";
import { getUserEntitlements, assertCanCreateProject, assertCanCreateChapter, assertCreditsFor, deductCredits, grantCredits } from "@/lib/entitlements";
import { users, plans, subscriptions, creditAccounts, creditTransactions, projects } from "@/lib/db/schema";
import { eq } from "drizzle-orm";

describe("entitlements", () => {
  const userId = "22222222-2222-4222-8222-222222222222";

  beforeAll(async () => {
    await getDb();
    try { await runMigrations(); } catch { /* already applied */ }
    const db = await getDb();
    // seed the free plan
    await db.insert(plans).values({
      id: "33333333-3333-4333-8333-333333333333",
      code: "free", name: "Free", monthlyPriceCents: 0, annualPriceCents: 0,
      generationCredits: 20, humanizationLimit: 5, maxProjects: 2, maxChapters: 10,
      maxManuscriptWords: 5000, exportEnabled: false, features: [], modelAccess: [],
      sortOrder: 0, isActive: true,
    }).onConflictDoNothing();
    // seed user
    await db.insert(users).values({ id: userId, email: "entitlement-test@example.com", name: "Test User", passwordHash: "test", role: "USER", status: "ACTIVE" }).onConflictDoNothing();
    // seed free subscription + credits
    await db.insert(subscriptions).values({ id: "44444444-4444-4444-8444-444444444444", userId, planId: "33333333-3333-4333-8333-333333333333", status: "active", provider: "stripe", providerCustomerId: null, providerSubscriptionId: null, currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30*24*60*60*1000) }).onConflictDoNothing();
    await db.insert(creditAccounts).values({ id: "55555555-5555-4555-8555-555555555555", userId, balance: 20, allocated: 0 }).onConflictDoNothing();
    // create 2 projects (at the limit)
    await db.insert(projects).values({ id: "66666666-6666-4666-8666-666666666661", userId, title: "P1", status: "draft" }).onConflictDoNothing();
    await db.insert(projects).values({ id: "66666666-6666-4666-8666-666666666662", userId, title: "P2", status: "draft" }).onConflictDoNothing();
  }, 60000);

  it("admin gets unlimited entitlements", async () => {
    const admin = { id: "99999999-9999-4999-8999-999999999999", email: "admin@example.com", name: "Admin", role: "ADMIN", status: "ACTIVE", passwordHash: "x", createdAt: new Date(), updatedAt: new Date() } as any;
    const e = await getUserEntitlements(admin);
    expect(e.planCode).toBe("admin");
    expect(e.credits).toBe(-1);
    expect(e.unlimitedProjects).toBe(true);
    expect(e.isAdmin).toBe(true);
  });

  it("free-tier user is limited to 2 projects", async () => {
    const db = await getDb();
    const u = (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0];
    const e = await getUserEntitlements(u as any);
    expect(e.maxProjects).toBe(2);
    await expect(assertCanCreateProject(u as any, 2)).rejects.toThrow();
  });
});

describe("entitlement errors", () => {
  const userId = "22222222-2222-4222-8222-222222222223";
  const planId = "33333333-3333-4333-8333-333333333333";
  const creditAccountId = "55555555-5555-4555-8555-555555555556";

  async function user() {
    const db = await getDb();
    return (await db.select().from(users).where(eq(users.id, userId)).limit(1))[0] as any;
  }
  async function setBalance(balance: number) {
    const db = await getDb();
    await db.update(creditAccounts).set({ balance }).where(eq(creditAccounts.userId, userId));
  }
  async function balance() {
    const db = await getDb();
    return (await db.select().from(creditAccounts).where(eq(creditAccounts.userId, userId)).limit(1))[0]!.balance;
  }

  beforeAll(async () => {
    const db = await getDb();
    await db.insert(plans).values({
      id: planId, code: "free", name: "Free", monthlyPriceCents: 0, annualPriceCents: 0,
      generationCredits: 20, humanizationLimit: 5, maxProjects: 2, maxChapters: 10,
      maxManuscriptWords: 5000, exportEnabled: false, features: [], modelAccess: [],
      sortOrder: 0, isActive: true,
    }).onConflictDoNothing();
    await db.insert(users).values({ id: userId, email: "entitlement-errors@example.com", name: "Test User", passwordHash: "test", role: "USER", status: "ACTIVE" }).onConflictDoNothing();
    await db.insert(subscriptions).values({ id: "44444444-4444-4444-8444-444444444445", userId, planId, status: "active", provider: "stripe", currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) }).onConflictDoNothing();
    await db.insert(creditAccounts).values({ id: creditAccountId, userId, balance: 20, allocated: 0 }).onConflictDoNothing();
  }, 60000);

  it("reports the plan limit with the limit, the current count and the plan", async () => {
    const err = await assertCanCreateProject(await user(), 2).catch((e) => e);
    expect(err.code).toBe("PLAN_LIMIT_REACHED");
    expect(err.status).toBe(403);
    expect(err.category).toBe("entitlement");
    expect(err.details).toMatchObject({ limit: 2, current: 2, planCode: "free", resource: "projects" });
    expect(err.message).toContain("2 projects");
    expect(err.action).toBeTruthy();

    const chapterErr = await assertCanCreateChapter(await user(), 10).catch((e) => e);
    expect(chapterErr.code).toBe("PLAN_LIMIT_REACHED");
    expect(chapterErr.details).toMatchObject({ limit: 10, current: 10, resource: "chapters" });

    // Below the limit the call succeeds.
    await expect(assertCanCreateProject(await user(), 1)).resolves.toMatchObject({ planCode: "free" });
  });

  it("reports insufficient credits with the required and available amounts", async () => {
    await setBalance(0);
    const err = await assertCreditsFor(await user(), 1, "humanize").catch((e) => e);
    expect(err.code).toBe("INSUFFICIENT_CREDITS");
    expect(err.status).toBe(402);
    expect(err.details).toMatchObject({ required: 1, available: 0, planCode: "free" });
    expect(err.message).toContain("0");
  });

  it("deducts credits atomically and never lets the balance go negative", async () => {
    await setBalance(1);
    const u = await user();
    const results = await Promise.allSettled([
      deductCredits(u, 1, "test", "ref-a"),
      deductCredits(u, 1, "test", "ref-b"),
      deductCredits(u, 1, "test", "ref-c"),
    ]);
    const succeeded = results.filter((r) => r.status === "fulfilled" && r.value === true);
    const failed = results.filter((r) => r.status === "rejected");
    expect(succeeded.length).toBe(1);
    expect(failed.length).toBe(2);
    for (const f of failed) expect((f as PromiseRejectedResult).reason.code).toBe("INSUFFICIENT_CREDITS");
    expect(await balance()).toBe(0);
  });

  it("records a ledger entry for every deduction and grant", async () => {
    await setBalance(5);
    const db = await getDb();
    const u = await user();
    await deductCredits(u, 2, "chapter generation", "job-1");
    await grantCredits(u, 3, "plan renewal", "cycle-1");
    expect(await balance()).toBe(6);
    const rows = await db.select().from(creditTransactions).where(eq(creditTransactions.userId, userId));
    expect(rows.some((r: any) => r.amount === -2 && r.type === "debit" && r.reference === "job-1")).toBe(true);
    expect(rows.some((r: any) => r.amount === 3 && r.type === "grant" && r.reference === "cycle-1")).toBe(true);
  });

  it("never deducts from administrators or for non-positive amounts", async () => {
    const admin = { id: "99999999-9999-4999-8999-999999999999", email: "admin@example.com", name: "Admin", role: "ADMIN", status: "ACTIVE", passwordHash: "x", createdAt: new Date(), updatedAt: new Date() } as any;
    expect(await deductCredits(admin, 5, "test")).toBe(false);
    await setBalance(4);
    expect(await deductCredits(await user(), 0, "test")).toBe(false);
    expect(await deductCredits(await user(), -3, "test")).toBe(false);
    expect(await balance()).toBe(4);
  });

  it("explains a missing credit account instead of failing generically", async () => {
    const db = await getDb();
    const orphanId = "22222222-2222-4222-8222-222222222224";
    await db.insert(users).values({ id: orphanId, email: "entitlement-orphan@example.com", name: "Orphan", passwordHash: "test", role: "USER", status: "ACTIVE" }).onConflictDoNothing();
    const orphan = (await db.select().from(users).where(eq(users.id, orphanId)).limit(1))[0] as any;
    const err = await deductCredits(orphan, 1, "test").catch((e) => e);
    expect(err.code).toBe("INSUFFICIENT_CREDITS");
    expect(err.meta.creditAccountMissing).toBe(true);
    expect(err.message).toContain("no credit balance record");
  });
});
