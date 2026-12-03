"use client";
/**
 * Last-resort boundary for errors thrown by the root layout itself. It replaces the
 * whole document, so it must render its own <html>/<body> and cannot use app providers.
 */
import { useEffect } from "react";

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("Taleora application error", { name: error.name, digest: error.digest });
  }, [error]);

  return (
    <html lang="en" className="dark">
      <body style={{ margin: 0, background: "#080B0D", color: "#F5F7F5", fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" }}>
        <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: "24px" }}>
          <div style={{ maxWidth: 520, width: "100%" }}>
            <h1 style={{ fontSize: 24, fontWeight: 700, margin: "0 0 12px" }}>Taleora could not start</h1>
            <p style={{ margin: "0 0 12px", lineHeight: 1.5 }}>
              An unexpected error stopped the application from rendering. Reloading usually fixes it.
            </p>
            {error.digest && (
              <p style={{ margin: "0 0 16px", fontFamily: "ui-monospace, Menlo, monospace", fontSize: 12, opacity: 0.7 }}>
                Reference ID: {error.digest}
              </p>
            )}
            <button
              type="button"
              onClick={reset}
              style={{ background: "#39FF14", color: "#080B0D", border: 0, borderRadius: 8, padding: "10px 18px", fontWeight: 700, cursor: "pointer" }}
            >
              Reload
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
