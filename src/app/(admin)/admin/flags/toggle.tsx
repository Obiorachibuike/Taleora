"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { api, isApiError } from "@/lib/api/client";
import { useToast } from "@/components/ui";

export default function FlagToggle({ id, enabled: initial }: { id: string; enabled: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [enabled, setEnabled] = useState(initial);
  const [busy, setBusy] = useState(false);

  async function toggle() {
    setBusy(true);
    const next = !enabled;
    try {
      await api(`/api/v1/admin/flags/${id}`, { method: "PATCH", body: JSON.stringify({ enabled: next }) });
      setEnabled(next);
      toast.success(next ? "Feature flag enabled." : "Feature flag disabled.");
      router.refresh();
    } catch (err) {
      // Never fail silently: the toggle stays where it was and the reason is shown.
      toast.error(err, isApiError(err) ? err.title : "The feature flag could not be changed");
    } finally { setBusy(false); }
  }

  return (
    <button type="button" onClick={toggle} disabled={busy} aria-pressed={enabled} aria-label={enabled ? "Disable feature flag" : "Enable feature flag"} className={`relative h-7 w-12 rounded-full transition-colors disabled:opacity-60 ${enabled ? "bg-accent" : "bg-elevated border border-line"}`}>
      <span className={`absolute top-1 h-5 w-5 rounded-full bg-white transition-transform ${enabled ? "translate-x-6" : "translate-x-1"}`} />
    </button>
  );
}
