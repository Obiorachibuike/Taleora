"use client";
import { useState, useEffect } from "react";
import { api } from "@/lib/api/client";
import { ErrorAlert, Alert } from "@/components/ui";
import Link from "next/link";

const MODES = ["natural", "emotional", "literary", "conversational", "cinematic", "simple", "professional", "deep"];
const INTENSITIES = ["light", "balanced", "deep"];

export default function HumanizerPage() {
  const [text, setText] = useState("");
  const [mode, setMode] = useState("natural");
  const [intensity, setIntensity] = useState("balanced");
  const [job, setJob] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [history, setHistory] = useState<any[]>([]);
  const [historyError, setHistoryError] = useState<unknown>(null);

  useEffect(() => {
    api<{ jobs: any[] }>("/api/v1/humanization").then((r) => setHistory((r as any).data?.jobs ?? [])).catch((err) => setHistoryError(err));
  }, []);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setJob(null);
    if (text.trim().length < 20) { setError("Please enter at least 20 characters so there is enough context to rewrite."); return; }
    setLoading(true);
    try {
      const res = await api<{ job: any }>("/api/v1/humanization", { method: "POST", body: JSON.stringify({ text, mode, intensity }) });
      setJob((res as any).data?.job ?? null);
      pollJob((res as any).data?.job?.id);
    } catch (err) {
      setError(err);
      setLoading(false);
    }
  }

  async function pollJob(id: string) {
    const started = Date.now();
    let consecutiveFailures = 0;
    while (Date.now() - started < 120000) {
      try {
        const res = await api<{ job: any }>(`/api/v1/humanization/${id}`);
        consecutiveFailures = 0;
        setJob((res as any).data?.job ?? null);
        const status = (res as any).data?.job?.status;
        if (status === "completed" || status === "failed" || status === "cancelled") {
          setLoading(false);
          return;
        }
      } catch (err) {
        // A single failed poll is usually a blip; give up only when the status cannot be
        // read repeatedly, and then say why instead of leaving the spinner running.
        consecutiveFailures += 1;
        if (consecutiveFailures >= 3) {
          setError(err);
          setLoading(false);
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    setError("This humanization is taking longer than two minutes. It is still running in the background — check your history in a moment.");
    setLoading(false);
  }

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-6">
        <p className="text-xs uppercase tracking-[0.3em] text-accent">AI Humanizer</p>
        <h1 className="mt-2 font-display text-3xl font-bold">Natural, expressive prose — your style preserved</h1>
        <p className="mt-2 text-muted">Not a synonym swap. Your meaning, characters and story continuity are kept — only the rhythm and the voice are transformed.</p>
      </div>

      <form onSubmit={onSubmit} className="rounded-2xl border border-line bg-surface p-6">
        <div className="grid gap-4 md:grid-cols-2">
          <label className="block">
            <span className="text-xs uppercase tracking-wide text-muted">Mode</span>
            <select value={mode} onChange={(e) => setMode(e.target.value)} className="mt-1 w-full rounded-lg bg-canvas border border-line px-4 py-3 text-ink focus:outline-none focus:border-accent">
              {MODES.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="text-xs uppercase tracking-wide text-muted">Intensity</span>
            <select value={intensity} onChange={(e) => setIntensity(e.target.value)} className="mt-1 w-full rounded-lg bg-canvas border border-line px-4 py-3 text-ink focus:outline-none focus:border-accent">
              {INTENSITIES.map((i) => <option key={i} value={i}>{i}</option>)}
            </select>
          </label>
        </div>
        <label className="block mt-4">
          <span className="text-xs uppercase tracking-wide text-muted">Your text</span>
          <textarea required minLength={20} rows={12} value={text} onChange={(e) => setText(e.target.value)} className="mt-1 w-full rounded-lg bg-canvas border border-line px-4 py-3 text-ink focus:outline-none focus:border-accent" placeholder="Paste or write the passage you want to transform…" />
        </label>
        {error ? <ErrorAlert error={error} onDismiss={() => setError(null)} className="mt-3" /> : null}
        <button disabled={loading} type="submit" className="mt-4 w-full rounded-lg bg-accent py-4 font-bold text-canvas hover:bg-accent-dim disabled:opacity-50">
          {loading ? "Processing — this can take a moment…" : "Humanize with AI"}
        </button>
      </form>

      {job && (
        <div className="mt-8 grid gap-4 lg:grid-cols-2">
          <div className="rounded-2xl border border-line bg-surface p-6">
            <p className="text-xs uppercase tracking-wide text-muted">Status</p>
            <p className="mt-2 text-2xl font-bold">{job.status}</p>
            {job.progress !== undefined && <p className="text-sm text-muted mt-1">{job.progress}% — {job.currentStage ?? "…"}</p>}
            {job.status === "failed" && (
              <Alert variant="error" title="This humanization failed" className="mt-3">
                {job.errorMessage ?? "The humanization could not be completed. Try again."}
              </Alert>
            )}
            {job.status === "cancelled" && (
              <Alert variant="warning" title="This humanization was cancelled" className="mt-3">
                Nothing was changed. Start a new humanization when you are ready.
              </Alert>
            )}
            {job.warnings?.length > 0 && (
              <Alert variant="warning" title="Some parts were left unchanged" className="mt-3">
                <ul className="space-y-1 text-xs">{job.warnings.slice(0, 5).map((w: string, i: number) => <li key={i}>• {w}</li>)}</ul>
              </Alert>
            )}
          </div>
          <div className="rounded-2xl border border-line bg-surface p-6">
            <p className="text-xs uppercase tracking-wide text-muted">Result</p>
            <pre className="mt-2 whitespace-pre-wrap text-sm text-ink leading-relaxed max-h-96 overflow-y-auto">{job.resultText ?? (job.status === "completed" ? "" : "Still processing…")}</pre>
          </div>
        </div>
      )}

      {historyError ? <ErrorAlert error={historyError} onDismiss={() => setHistoryError(null)} className="mt-6" /> : null}
      {history.length > 0 && (
        <div className="mt-10">
          <h2 className="font-display text-xl font-bold">History</h2>
          <ul className="mt-4 divide-y divide-line rounded-2xl border border-line bg-surface">
            {history.slice(0, 10).map((h: any) => (
              <li key={h.id} className="flex items-center justify-between px-4 py-3">
                <div>
                  <p className="text-sm font-medium">{h.mode} · {h.intensity}</p>
                  <p className="text-xs text-muted">{new Date(h.createdAt).toLocaleString()}</p>
                </div>
                <span className="text-xs text-muted">{h.status}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
