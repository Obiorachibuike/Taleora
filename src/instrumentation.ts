/**
 * Next.js instrumentation hook — runs once when the server starts (Node.js runtime).
 *
 * Reports every missing or invalid environment variable in one structured line so a
 * misconfigured deployment is visible in the logs immediately, instead of surfacing as
 * an error on the first request that needs the variable.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { reportEnvIssues } = await import("@/lib/env");
    reportEnvIssues(process.env, { service: "web" });
  }
}
