"use client";
/**
 * Route-level error boundary. Shows what failed, what the user can do next and a
 * reference ID for support — never a stack trace.
 */
import { useEffect } from "react";
import Link from "next/link";
import { Alert, Button } from "@/components/ui";

export default function ErrorBoundary({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    // The server already logged the failure with its reference ID; this is the browser-side trace.
    console.error("Taleora page error", { name: error.name, digest: error.digest });
  }, [error]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-6">
      <div className="w-full max-w-lg space-y-5">
        <h1 className="font-display text-2xl font-bold">This page could not be loaded</h1>
        <Alert
          variant="error"
          title="Something went wrong while rendering this page."
          action="Try again. If the problem persists, share the reference ID with support."
          referenceId={error.digest ?? null}
          onRetry={reset}
        >
          Your work is saved. Reloading this page will not lose any chapters or projects.
        </Alert>
        <div className="flex gap-3">
          <Button variant="accent" onClick={reset}>Try again</Button>
          <Link href="/dashboard"><Button variant="secondary">Go to dashboard</Button></Link>
        </div>
      </div>
    </main>
  );
}
