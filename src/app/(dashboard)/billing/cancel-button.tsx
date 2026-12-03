"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api/client";
import { ErrorAlert, useToast } from "@/components/ui";

export default function CancelSubscriptionButton() {
  const router = useRouter();
  const toast = useToast();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function onClick() {
    if (!confirm("Cancel your subscription at the end of the current period?")) return;
    setLoading(true);
    setError(null);
    try {
      await api("/api/v1/subscriptions/cancel", { method: "POST" });
      toast.success("Your subscription will end at the close of the current billing period.");
      router.refresh();
    } catch (err) { setError(err); }
    finally { setLoading(false); }
  }

  return (
    <div className="mt-4">
      <button onClick={onClick} disabled={loading} className="rounded-lg border border-red-500/40 text-red-400 px-4 py-2 text-sm font-semibold hover:bg-red-500/10 disabled:opacity-50">
        {loading ? "Cancelling…" : "Cancel subscription"}
      </button>
      <ErrorAlert error={error} onDismiss={() => setError(null)} className="mt-3" />
    </div>
  );
}
