import { withAuth, apiOk, queryInt } from "@/lib/api/handler";
import { listJobs } from "@/lib/jobs/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  const url = new URL(req.url);
  const limit = queryInt(url, "limit", 50, { min: 1, max: 100 });
  const offset = queryInt(url, "offset", 0, { min: 0, max: 100000 });
  const { jobs, total } = await listJobs(ctx.user!.id, limit, offset);
  return apiOk({ jobs, total, limit, offset }, ctx.requestId);
}, { operation: "listing generation jobs" });
