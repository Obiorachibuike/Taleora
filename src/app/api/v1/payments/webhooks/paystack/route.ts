import crypto from "node:crypto";
import { getDb } from "@/lib/db";
import { payments, subscriptions, creditTransactions, users } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { appError, errorResponse, logError, normalizeRequestId, successResponse, toAppError } from "@/lib/errors";
import { log } from "@/lib/logging";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Paystack webhook — verifies the HMAC-SHA512 signature over the raw body, then records
 * the payment idempotently. Every response uses the standard envelope so the provider's
 * delivery log shows the exact reason for a rejection.
 */
export async function POST(req: Request) {
  // One identifier for the whole request: response body, headers and server log.
  const requestId = normalizeRequestId(req.headers.get("x-request-id"));
  const referenceId = requestId;
  const route = "POST /api/v1/payments/webhooks/paystack";
  try {
    const raw = await req.text();
    const secret = process.env.PAYSTACK_WEBHOOK_SECRET?.trim() || process.env.PAYSTACK_SECRET_KEY?.trim();
    if (!secret) {
      throw appError("PAYMENT_PROVIDER_NOT_CONFIGURED", {
        message: "Paystack webhooks cannot be verified because neither PAYSTACK_WEBHOOK_SECRET nor PAYSTACK_SECRET_KEY is configured.",
        action: "Add PAYSTACK_WEBHOOK_SECRET (or PAYSTACK_SECRET_KEY) to the deployment environment and restart the application.",
        meta: { envMissing: ["PAYSTACK_WEBHOOK_SECRET"], paymentProvider: "paystack" },
      });
    }
    const signature = req.headers.get("x-paystack-signature") ?? "";
    const expected = crypto.createHmac("sha512", secret).update(raw).digest("hex");
    if (!safeEqualHex(signature, expected)) {
      throw appError("PAYMENT_WEBHOOK_SIGNATURE_INVALID", {
        message: "The Paystack webhook signature does not match the request body, so the event was rejected.",
        meta: { paymentProvider: "paystack", signaturePresent: signature.length > 0 },
      });
    }

    let event: any;
    try {
      event = JSON.parse(raw);
    } catch (err) {
      throw appError("INVALID_JSON", {
        message: "The Paystack webhook body is not valid JSON, so the event was rejected.",
        cause: err,
      });
    }

    const data = (event?.data ?? {}) as any;
    // Only a real transaction reference identifies a payment; `status` is never a reference.
    const reference = typeof data.reference === "string" && data.reference ? data.reference : null;
    if (!reference) {
      return successResponse({ received: true, ignored: true, reason: "The event has no transaction reference." }, requestId);
    }

    if (event.event === "charge.success" && data.status === "success") {
      const db = await getDb();
      const existing = await db.select().from(payments).where(eq(payments.reference, reference)).limit(1);
      if (!existing[0]) {
        const [payment] = await db.insert(payments).values({
          id: crypto.randomUUID(),
          userId: await findUserByEmail(db, data.customer?.email ?? null),
          provider: "paystack",
          reference,
          providerPaymentId: String(data.id ?? ""),
          amount: Number(data.amount ?? 0),
          currency: String(data.currency ?? "NGN"),
          status: "success",
          subscriptionId: String(data.subscription_id ?? ""),
          metadata: { event: event.event, channel: data.channel },
        }).returning();

        // Plan assignment happens through subscription activations — do NOT fabricate credit grants.
        // Only record a ledger transaction when the payment could be matched to a real user.
        if (payment.userId) {
          try {
            await db.insert(creditTransactions).values({
              id: crypto.randomUUID(),
              userId: payment.userId,
              amount: 0,
              type: "adjustment",
              reason: `paystack:${event.event}`,
              reference,
            });
          } catch (err) {
            // The payment is already recorded; a missing ledger note must not make the
            // provider retry the webhook, but it is logged with its own reference ID.
            logError(toAppError(err, { operation: "recording the payment ledger entry", route }), { requestId, referenceId, extra: { paymentReference: reference } });
          }
          const subRows = await db.select().from(subscriptions).where(eq(subscriptions.userId, payment.userId)).limit(1);
          if (subRows[0]) await db.update(subscriptions).set({ status: "active", updatedAt: new Date() }).where(eq(subscriptions.id, subRows[0].id));
        } else {
          log.warn("Paystack payment could not be matched to a user", { paymentReference: reference, customerEmailPresent: !!data.customer?.email });
        }
      }
    }
    return successResponse({ received: true }, requestId);
  } catch (err) {
    const appErr = toAppError(err, { operation: "handling a Paystack webhook", route });
    logError(appErr, { requestId, referenceId, route, method: "POST" });
    // 5xx tells the provider to retry; 4xx means the event itself is unacceptable.
    return errorResponse(appErr.withReferenceId(referenceId), { requestId, referenceId });
  }
}

function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function findUserByEmail(db: any, email: string | null): Promise<string | null> {
  if (!email || typeof email !== "string") return null;
  const rows = await db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(1);
  return rows[0]?.id ?? null;
}
