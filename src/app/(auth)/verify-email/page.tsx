"use client";
import { Suspense } from "react";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { api } from "@/lib/api/client";
import { ErrorAlert } from "@/components/ui";

function Inner() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!token) { setError("This link is missing its verification token. Open the link from your verification email, or request a new one from your profile."); return; }
    api(`/api/v1/auth/verify-email?token=${encodeURIComponent(token)}`)
      .then(() => setDone(true))
      .catch((err) => setError(err));
  }, [token]);

  return (
    <main className="min-h-screen flex items-center justify-center bg-canvas px-6">
      <div className="w-full max-w-md text-center">
        <h1 className="font-display text-2xl font-bold">{done ? "Email verified" : error ? "Verification failed" : "Verifying…"}</h1>
        {done && <p className="mt-4 text-muted">Your email is verified. You can now log in.</p>}
        {!done && !error && <p className="mt-4 text-muted">Please wait…</p>}
        {error ? <ErrorAlert error={error} className="mt-4 text-left" /> : null}
        <Link href={done ? "/login" : "/dashboard"} className="mt-6 inline-block text-sm text-accent hover:underline">Continue →</Link>
      </div>
    </main>
  );
}

export default function Wrapper() {
  return (
    <Suspense fallback={<main className="min-h-screen flex items-center justify-center bg-canvas px-6"><p className="text-muted">Loading…</p></main>}>
      <Inner />
    </Suspense>
  );
}
