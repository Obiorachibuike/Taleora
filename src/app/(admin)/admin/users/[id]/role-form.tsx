"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api/client";
import { useToast } from "@/components/ui";

export default function RoleChangeForm({ userId, currentRole }: { userId: string; currentRole: string }) {
  const router = useRouter();
  const toast = useToast();
  const [role, setRole] = useState(currentRole);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      await api(`/api/v1/admin/users/${userId}`, { method: "PATCH", body: JSON.stringify({ role }) });
      toast.success(`Role changed to ${role}.`);
      router.refresh();
    } catch (err) {
      toast.error(err, "The role could not be changed");
    } finally { setLoading(false); }
  }

  return (
    <form onSubmit={onSubmit} className="flex items-center gap-3">
      <select value={role} onChange={(e) => setRole(e.target.value)} className="rounded-lg bg-canvas border border-line px-3 py-2 text-ink">
        <option value="USER">USER</option>
        <option value="ADMIN">ADMIN</option>
        <option value="SUPER_ADMIN">SUPER_ADMIN</option>
      </select>
      <button type="submit" disabled={loading || role === currentRole} className="rounded-lg bg-accent px-4 py-2 text-sm font-bold text-canvas disabled:opacity-50">{loading ? "Saving…" : "Update"}</button>
    </form>
  );
}
