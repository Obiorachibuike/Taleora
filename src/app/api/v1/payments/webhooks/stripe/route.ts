import crypto from "node:crypto";
import { getDb } from "@/lib/db";
import { payments, subscriptions, users } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { appError, errorResponse, logError, normalizeRequestId, successResponse, toAppError } from "@/lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Stripe rejects signatures whose timestamp is older than this (replay protection). */
const SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Stripe webhook — verifies the `stripe-signature` header (HMAC-SHA256 over
 * "<timestamp>.<payload>"), enforces the timestamp tolerance and records the payment
 * idempotently.
 */
export async function POST(req: Request) {
  // One identifier for the whole request: response body, headers and server log.
  const requestId = normalizeRequestId(req.headers.get("x-request-id"));
  const referenceId = requestId;
  const route = "POST /api/v1/payments/webhooks/stripe";
  try {
    const raw = await req.text();
    const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!secret) {
      throw appError("PAYMENT_PROVIDER_NOT_CONFIGURED", {
        message: "Stripe webhooks cannot be verified because STRIPE_WEBHOOK_SECRET is not configured.",
        action: "Add STRIPE_WEBHOOK_SECRET (the webhook signing secret from the Stripe dashboard) to the deployment environment and restart the application.",
        meta: { envMissing: ["STRIPE_WEBHOOK_SECRET"], paymentProvider: "stripe" },
      });
    }
    const header = req.headers.get("stripe-signature") ?? "";
    const signatureError = verifyStripeSignature(raw, header, secret);
    if (signatureError) {
      throw appError("PAYMENT_WEBHOOK_SIGNATURE_INVALID", {
        message: `The Stripe webhook signature is invalid: ${signatureError}`,
        meta: { paymentProvider: "stripe" },
      });
    }

    let event: any;
    try {
      event = JSON.parse(raw);
    } catch (err) {
      throw appError("INVALID_JSON", {
        message: "The Stripe webhook body is not valid JSON, so the event was rejected.",
        cause: err,
      });
    }

    const data = event?.data?.object ?? {};
    if (event?.type === "invoice.payment_succeeded") {
      const db = await getDb();
      const customerEmail = typeof data?.customer_email === "string" ? data.customer_email : null;
      const user = customerEmail ? (await db.select().from(users).where(eq(users.email, customerEmail.toLowerCase())).limit(1))[0] : null;
      const reference = typeof data?.id === "string" && data.id ? data.id : crypto.randomUUID();
      const existing = await db.select().from(payments).where(eq(payments.reference, reference)).limit(1);
      if (!existing[0]) {
        await db.insert(payments).values({
          id: crypto.randomUUID(),
          userId: user?.id ?? null,
          provider: "stripe",
          reference,
          providerPaymentId: String(data?.id ?? ""),
          amount: Number(data?.amount_paid ?? 0),
          currency: String(data?.currency ?? "usd").toUpperCase(),
          status: "success",
          subscriptionId: String(data?.subscription ?? ""),
          metadata: { event: event.type },
        });
        if (user?.id) {
          const subRows = await db.select().from(subscriptions).where(eq(subscriptions.userId, user.id)).limit(1);
          if (subRows[0]) await db.update(subscriptions).set({ status: "active", updatedAt: new Date() }).where(eq(subscriptions.id, subRows[0].id));
        }
      }
    }
    return successResponse({ received: true }, requestId);
  } catch (err) {
    const appErr = toAppError(err, { operation: "handling a Stripe webhook", route });
    logError(appErr, { requestId, referenceId, route, method: "POST" });
    return errorResponse(appErr.withReferenceId(referenceId), { requestId, referenceId });
  }
}

/** Returns null when the signature is valid, or the reason it is not. */
function verifyStripeSignature(payload: string, header: string, secret: string): string | null {
  // format: t=<timestamp>,v1=<signature>[,v1=<signature2>...]
  if (!header) return "the stripe-signature header is missing.";
  let timestamp: string | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") timestamp = v;
    else if (k === "v1") signatures.push(v);
  }
  if (!timestamp || signatures.length === 0) return "the header does not contain a timestamp and a v1 signature.";

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return "the signature timestamp is not a number.";
  const age = Math.abs(Math.floor(Date.now() / 1000) - ts);
  if (age > SIGNATURE_TOLERANCE_SECONDS) {
    return `the signature timestamp is ${age} seconds away from the current time (tolerance: ${SIGNATURE_TOLERANCE_SECONDS} seconds), so the event may be a replay.`;
  }

  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  for (const sig of signatures) {
    const sigBuf = Buffer.from(sig, "utf8");
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;
  }
  return "no v1 signature matches the payload.";
}
