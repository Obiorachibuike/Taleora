/**
 * Password hashing and strength rules.
 *
 * `verifyPasswordDetailed` distinguishes "the password is wrong" from "the stored hash
 * could not be verified" (corrupted or unsupported hash). The two cases need very
 * different responses: the first is a normal 401, the second is a server-side fault
 * that must be reported as such instead of being reported as a wrong password.
 */
import bcrypt from "bcryptjs";
import { appError } from "@/lib/errors";

const ROUNDS = 12;
const BCRYPT_HASH_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

export async function hashPassword(plain: string): Promise<string> {
  try {
    return await bcrypt.hash(plain, ROUNDS);
  } catch (err) {
    throw appError("AUTH_PASSWORD_HASH_FAILED", {
      cause: err,
      meta: { internalMessage: err instanceof Error ? err.message : String(err), rounds: ROUNDS },
    });
  }
}

export interface PasswordVerification {
  ok: boolean;
  /** Set when verification itself failed (not simply a wrong password). */
  error?: unknown;
}

export async function verifyPasswordDetailed(plain: string, hash: string): Promise<PasswordVerification> {
  if (typeof hash !== "string" || !BCRYPT_HASH_RE.test(hash)) {
    return { ok: false, error: new Error("stored password hash is not a valid bcrypt hash") };
  }
  try {
    return { ok: await bcrypt.compare(plain, hash) };
  } catch (err) {
    return { ok: false, error: err };
  }
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  const result = await verifyPasswordDetailed(plain, hash);
  return result.ok;
}

export interface PasswordStrength {
  ok: boolean;
  message?: string;
  /** Every unmet requirement, so the UI can show all of them at once. */
  issues: string[];
}

export function validatePasswordStrength(plain: string): PasswordStrength {
  const issues: string[] = [];
  if (typeof plain !== "string" || plain.length === 0) {
    return { ok: false, message: "A password is required.", issues: ["A password is required."] };
  }
  if (plain.length < 8) issues.push("Password must be at least 8 characters long.");
  if (plain.length > 256) issues.push("Password must be at most 256 characters long.");
  if (!/[A-Za-z]/.test(plain)) issues.push("Password must contain at least one letter.");
  if (!/[0-9]/.test(plain)) issues.push("Password must contain at least one number.");
  return issues.length === 0 ? { ok: true, issues } : { ok: false, message: issues[0], issues };
}
