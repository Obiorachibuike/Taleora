import { withAuth, apiOk, appError, uuidParam } from "@/lib/api/handler";
import { getJob } from "@/lib/jobs/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  const jobId = uuidParam(ctx.params.id, "job id");
  const job = await getJob(jobId, ctx.user!.id);
  if (!job) throw appError("JOB_NOT_FOUND", { details: { jobId } });
  return apiOk({ job }, ctx.requestId);
}, { operation: "reading a generation job" });
