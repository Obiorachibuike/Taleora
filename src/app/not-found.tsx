import Link from "next/link";
import { Button } from "@/components/ui";

export default function NotFound() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-6">
      <div className="w-full max-w-lg space-y-5 text-center">
        <p className="font-mono text-sm uppercase tracking-widest text-muted">404</p>
        <h1 className="font-display text-3xl font-bold">This page does not exist</h1>
        <p className="text-sm text-muted">
          The link may be mistyped, or the page may have been moved or unpublished.
        </p>
        <div className="flex justify-center gap-3">
          <Link href="/dashboard"><Button variant="accent">Go to dashboard</Button></Link>
          <Link href="/"><Button variant="secondary">Home</Button></Link>
        </div>
      </div>
    </main>
  );
}
