import { withAuth, apiOk, uuidParam } from "@/lib/api/handler";
import { cancelJob } from "@/lib/jobs/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Cancel a queued or running job. `cancelJob` throws the precise reason when the job
 * cannot be cancelled (not found, already completed, already failed, already cancelled),
 * so a successful response always means the job is now CANCELLED.
 */
export const POST = withAuth(async (req, ctx) => {
  const jobId = uuidParam(ctx.params.id, "job id");
  const job = await cancelJob(jobId, ctx.user!.id);
  return apiOk({ cancelled: true, jobId: job.id, status: job.status, canceledAt: job.canceledAt }, ctx.requestId);
}, { operation: "cancelling a generation" });
