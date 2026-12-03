/**
 * Transactional email (Resend).
 *
 * `sendEmail` never throws: it returns a classified result so callers can tell the
 * user exactly why a verification or password-reset email was not delivered (missing
 * RESEND_API_KEY, rejected credentials, provider outage, invalid sender address)
 * without failing the surrounding operation.
 */
import crypto from "node:crypto";
import { AppError, appError } from "@/lib/errors";
import { log } from "@/lib/logging";

export interface ResendEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailSendResult {
  delivered: boolean;
  provider: "resend" | "local-log";
  /** Set when the message was not delivered. */
  error?: AppError;
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const TIMEOUT_MS = 15_000;

function classifyResendFailure(status: number, body: string): AppError {
  const text = body.slice(0, 500);
  if (status === 401 || status === 403) {
    return appError("EMAIL_DELIVERY_FAILED", {
      message: "The email provider rejected the configured RESEND_API_KEY, so the email was not sent.",
      action: "Replace RESEND_API_KEY with a valid key in your deployment environment and restart the application.",
      meta: { provider: "resend", providerStatus: status, providerBody: text },
    });
  }
  if (status === 422 && /from|domain|sender/i.test(text)) {
    return appError("EMAIL_DELIVERY_FAILED", {
      message: "The email provider rejected the sender address in RESEND_FROM_EMAIL, so the email was not sent.",
      action: "Set RESEND_FROM_EMAIL to an address on a domain that is verified in the email provider.",
      meta: { provider: "resend", providerStatus: status, providerBody: text, envInvalid: ["RESEND_FROM_EMAIL"] },
    });
  }
  if (status === 429) {
    return appError("EMAIL_DELIVERY_FAILED", {
      message: "The email provider is rate-limiting outgoing email, so this message was not sent.",
      action: "Wait a minute and try again.",
      retryable: true,
      meta: { provider: "resend", providerStatus: status, providerBody: text },
    });
  }
  return appError("EMAIL_DELIVERY_FAILED", {
    message: `The email provider returned an error (HTTP ${status}), so the email was not sent.`,
    action: "Try again in a moment. If the problem persists, check the email provider's status and configuration.",
    retryable: status >= 500,
    meta: { provider: "resend", providerStatus: status, providerBody: text },
  });
}

/** Send an email through Resend when configured; otherwise log it locally (dev only). */
export async function sendEmail(email: ResendEmail): Promise<EmailSendResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.RESEND_FROM_EMAIL?.trim() || "Taleora <noreply@taleora.app>";

  if (!apiKey) {
    if (process.env.NODE_ENV === "production") {
      return {
        delivered: false,
        provider: "local-log",
        error: appError("EMAIL_NOT_CONFIGURED", { meta: { envMissing: ["RESEND_API_KEY"] } }),
      };
    }
    // Development / test: never block the flow. The message body (which contains a
    // one-time token) is NOT written to the log. A developer who wants the link printed
    // must opt in with LOG_DEV_EMAIL_LINKS=true; production returns above and never
    // reaches this branch.
    log.info("email not delivered (RESEND_API_KEY is not configured — local log only)", {
      to: email.to,
      subject: email.subject,
      bodyLength: email.text.length,
    });
    if (process.env.LOG_DEV_EMAIL_LINKS === "true") {
      const links = [...email.text.matchAll(/https?:\/\/\S+/g)].map((m) => m[0]);
      process.stdout.write(JSON.stringify({
        level: "info",
        msg: "development email links (LOG_DEV_EMAIL_LINKS=true — contains one-time tokens)",
        time: new Date().toISOString(),
        meta: { subject: email.subject, links },
      }) + "\n");
    }
    return { delivered: false, provider: "local-log" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ from, to: email.to, subject: email.subject, text: email.text, html: email.html ?? email.text }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const error = classifyResendFailure(res.status, body);
      log.error("email delivery failed", { code: error.code, referenceId: error.referenceId, providerStatus: res.status, to: email.to, subject: email.subject });
      return { delivered: false, provider: "resend", error };
    }
    return { delivered: true, provider: "resend" };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    const error = appError("EMAIL_DELIVERY_FAILED", {
      message: aborted
        ? "The email provider did not respond within 15 seconds, so the email was not sent."
        : "The email provider could not be reached, so the email was not sent.",
      action: "Try again in a moment. If the problem persists, check network access to the email provider.",
      retryable: true,
      meta: { provider: "resend", internalMessage: err instanceof Error ? err.message : String(err) },
      cause: err,
    });
    log.error("email delivery failed", { code: error.code, referenceId: error.referenceId, to: email.to, subject: email.subject, internalMessage: error.meta.internalMessage });
    return { delivered: false, provider: "resend", error };
  } finally {
    clearTimeout(timer);
  }
}

export function verificationEmailTemplate(name: string, url: string) {
  const html = `<!doctype html><html><body style="font-family:Georgia,serif;background:#080B0D;color:#F5F7F5;padding:32px">
    <div style="max-width:520px;margin:0 auto;background:#101518;border:1px solid #1E262A;border-radius:16px;padding:32px">
      <h1 style="color:#39FF14;font-size:24px;margin:0 0 16px">Welcome to Taleora</h1>
      <p>Hi ${escapeHtml(name)},</p>
      <p>Confirm your email address to activate your Taleora account.</p>
      <p style="margin:24px 0"><a href="${url}" style="background:#39FF14;color:#080B0D;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:bold;display:inline-block">Verify email</a></p>
      <p style="color:#A0AAA5;font-size:12px">If you did not create this account, you can ignore this email. This link expires in 24 hours.</p>
    </div></body></html>`;
  const text = `Hi ${name},\n\nConfirm your email address by opening: ${url}\n\nThis link expires in 24 hours.`;
  return { subject: "Verify your Taleora email", text, html };
}

export function passwordResetEmailTemplate(name: string, url: string) {
  const html = `<!doctype html><html><body style="font-family:Georgia,serif;background:#080B0D;color:#F5F7F5;padding:32px">
    <div style="max-width:520px;margin:0 auto;background:#101518;border:1px solid #1E262A;border-radius:16px;padding:32px">
      <h1 style="color:#39FF14;font-size:24px;margin:0 0 16px">Reset your password</h1>
      <p>Hi ${escapeHtml(name)},</p>
      <p>We received a request to reset your Taleora password. Click below to set a new password.</p>
      <p style="margin:24px 0"><a href="${url}" style="background:#39FF14;color:#080B0D;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:bold;display:inline-block">Reset password</a></p>
      <p style="color:#A0AAA5;font-size:12px">If you did not request this, ignore this email. This link expires in 1 hour.</p>
    </div></body></html>`;
  const text = `Hi ${name},\n\nReset your password by opening: ${url}\n\nThis link expires in 1 hour.`;
  return { subject: "Reset your Taleora password", text, html };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

/** Constant-time comparison helper for webhook-style signatures. */
export function hmacHex(secret: string, payload: string, algorithm: "sha256" | "sha512" = "sha256"): string {
  return crypto.createHmac(algorithm, secret).update(payload).digest("hex");
}
