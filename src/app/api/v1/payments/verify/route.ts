import { withAuth, apiOk, parseBody, appError } from "@/lib/api/handler";
import { z } from "zod";
import { isAppError, toAppError } from "@/lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VERIFY_TIMEOUT_MS = 15_000;

const schema = z.object({ reference: z.string().trim().min(1, "The payment reference is required.").max(200) });

/** Paystack verification — server-side check, never trust the redirect alone. */
export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, schema);
  const key = process.env.PAYSTACK_SECRET_KEY?.trim();
  if (!key) {
    throw appError("PAYMENT_PROVIDER_NOT_CONFIGURED", {
      message: "Payment verification is unavailable because PAYSTACK_SECRET_KEY is not configured.",
      action: "Add PAYSTACK_SECRET_KEY to the deployment environment and restart the application.",
      meta: { envMissing: ["PAYSTACK_SECRET_KEY"], paymentProvider: "paystack" },
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(body.reference)}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: controller.signal,
    });
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    throw appError("PAYMENT_VERIFICATION_FAILED", {
      message: aborted
        ? "The payment provider did not respond within 15 seconds, so the payment could not be verified."
        : "The payment provider could not be reached, so the payment could not be verified.",
      action: "Wait a moment and try again. If you were charged, contact support with the payment reference.",
      retryable: true,
      meta: { paymentProvider: "paystack", reference: body.reference, internalMessage: err instanceof Error ? err.message : String(err) },
      cause: err,
    });
  } finally {
    clearTimeout(timer);
  }

  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const providerMessage = typeof data?.message === "string" ? data.message : "";
    if (res.status === 401 || res.status === 403) {
      throw appError("PAYMENT_PROVIDER_NOT_CONFIGURED", {
        message: "The payment provider rejected PAYSTACK_SECRET_KEY, so the payment could not be verified.",
        action: "Replace PAYSTACK_SECRET_KEY with a valid key in the deployment environment and restart the application.",
        meta: { paymentProvider: "paystack", providerStatus: res.status, providerMessage },
      });
    }
    if (res.status === 404) {
      throw appError("PAYMENT_REFERENCE_REQUIRED", {
        message: `The payment provider has no transaction with the reference "${body.reference}".`,
        action: "Check the payment reference and try again.",
        meta: { paymentProvider: "paystack", providerStatus: res.status, reference: body.reference },
      });
    }
    throw appError("PAYMENT_VERIFICATION_FAILED", {
      message: `The payment provider returned an error (HTTP ${res.status}) while verifying this payment.`,
      action: "Wait a moment and try again, or contact support with the payment reference.",
      retryable: res.status >= 500 || res.status === 429,
      meta: { paymentProvider: "paystack", providerStatus: res.status, providerMessage, reference: body.reference },
    });
  }

  const txn = data?.data;
  if (!txn || typeof txn.status !== "string") {
    throw appError("PAYMENT_VERIFICATION_FAILED", {
      message: "The payment provider returned a response without a transaction status, so the payment could not be verified.",
      action: "Wait a moment and try again, or contact support with the payment reference.",
      meta: { paymentProvider: "paystack", reference: body.reference },
    });
  }
  return apiOk(
    {
      reference: body.reference,
      status: txn.status,
      amount: txn.amount,
      currency: txn.currency,
      paidAt: txn.paid_at,
      // The caller must treat anything other than "success" as unpaid.
      verified: txn.status === "success",
    },
    ctx.requestId
  );
}, { operation: "verifying a payment" });

/** Exported for tests: classify a thrown value without leaking provider details. */
export function classifyPaymentError(err: unknown) {
  return isAppError(err) ? err : toAppError(err, { operation: "verifying a payment" });
}
