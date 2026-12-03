"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api/client";
import { ErrorAlert, useToast } from "@/components/ui";

export default function OutlineGenerateButton({ projectId }: { projectId: string }) {
  const router = useRouter();
  const toast = useToast();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function onClick() {
    setLoading(true);
    setError(null);
    try {
      const res = await api<{ created?: boolean; reused?: string | null }>("/api/v1/generation/outline", { method: "POST", body: JSON.stringify({ projectId }) });
      toast.success(res.data?.created === false ? "An outline generation is already running for this project." : "Outline generation started. It runs in the background.");
      router.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mt-4">
      <button onClick={onClick} disabled={loading} className="rounded-lg bg-accent px-4 py-2 text-sm font-bold text-canvas hover:bg-accent-dim disabled:opacity-50">
        {loading ? "Enqueuing…" : "Generate outline"}
      </button>
      <ErrorAlert error={error} onDismiss={() => setError(null)} className="mt-3" />
      <p className="mt-2 text-xs text-muted">Generation runs in the background — refresh in a moment.</p>
    </div>
  );
}
