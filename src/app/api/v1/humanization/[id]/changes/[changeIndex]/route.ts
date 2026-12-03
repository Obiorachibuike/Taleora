import { withAuth, apiOk, parseBody, requireOwnership, appError, uuidParam } from "@/lib/api/handler";
import { humanizeAcceptRejectSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { humanizationJobs, humanizationChanges } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (req, ctx) => {
  const id = uuidParam(ctx.params.id, "humanization job id");
  const db = await getDb();
  const jobRows = await db.select().from(humanizationJobs).where(eq(humanizationJobs.id, id)).limit(1);
  const job = jobRows[0];
  if (!job) throw appError("HUMANIZATION_JOB_NOT_FOUND", { details: { jobId: id } });
  requireOwnership(ctx.user!, job.userId);
  const body = await parseBody(req, humanizeAcceptRejectSchema);

  const pathIndex = Number(ctx.params.changeIndex);
  if (!Number.isInteger(pathIndex) || pathIndex < 0) {
    throw appError("INVALID_PATH_PARAMETER", {
      message: `The change index "${String(ctx.params.changeIndex).slice(0, 40)}" in the URL is not a whole number, so the change could not be found.`,
      action: "Open the humanization result and choose a change from the list.",
      details: { fields: [{ field: "changeIndex", message: "changeIndex must be a non-negative integer." }] },
    });
  }
  // The body may carry the index instead of the path; when both are present they must agree.
  if (body.index !== undefined && body.index !== pathIndex) {
    throw appError("VALIDATION_FAILED", {
      message: `The change index in the request body (${body.index}) does not match the one in the URL (${pathIndex}).`,
      action: "Send the request again from the current page.",
      details: { fields: [{ field: "index", message: "index must match the changeIndex in the URL." }] },
    });
  }
  const idx = pathIndex;

  const rows = await db.select().from(humanizationChanges).where(and(eq(humanizationChanges.jobId, job.id), eq(humanizationChanges.chunkIndex, idx))).limit(1);
  const change = rows[0];
  if (!change) throw appError("HUMANIZATION_CHANGE_NOT_FOUND", { details: { jobId: job.id, changeIndex: idx } });
  const [updated] = await db.update(humanizationChanges).set({ accepted: body.accepted }).where(eq(humanizationChanges.id, change.id)).returning();
  return apiOk({ change: updated }, ctx.requestId);
}, { operation: "updating a humanization change" });
