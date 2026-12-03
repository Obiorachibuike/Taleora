import { withAuth, apiOk, parseBody, requireOwnership, appError, uuidParam } from "@/lib/api/handler";
import { exportCreateSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { projects, exportJobs } from "@/lib/db/schema";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { getUserEntitlements } from "@/lib/entitlements";
import { enqueueJob } from "@/lib/jobs/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createSchema = exportCreateSchema.extend({
  // Accepted in the body as well as the query string.
  projectId: z.string().uuid().optional(),
});

const ACTIVE_STATUSES = ["pending", "queued", "processing", "QUEUED", "PROCESSING"];

export const GET = withAuth(async (req, ctx) => {
  const url = new URL(req.url);
  const db = await getDb();
  const conditions = [eq(exportJobs.userId, ctx.user!.id)];
  const projectIdRaw = url.searchParams.get("projectId");
  if (projectIdRaw) {
    conditions.push(eq(exportJobs.projectId, uuidParam(projectIdRaw, "projectId query parameter")));
  }
  const rows = await db.select().from(exportJobs).where(and(...conditions)).orderBy(desc(exportJobs.createdAt)).limit(30);
  return apiOk({ jobs: rows }, ctx.requestId);
}, { operation: "listing exports" });

export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, createSchema);
  const url = new URL(req.url);
  const projectIdRaw = url.searchParams.get("projectId") ?? url.searchParams.get("project") ?? body.projectId ?? null;
  if (!projectIdRaw) {
    throw appError("MISSING_REQUIRED_FIELD", {
      message: "The projectId is required to create an export, but it was not provided.",
      action: "Request the export from the project's page, or include ?projectId=<project id> in the request.",
      details: { fields: [{ field: "projectId", message: "projectId is required." }] },
    });
  }
  const projectId = uuidParam(projectIdRaw, "projectId");
  const db = await getDb();
  const projectRows = await db.select().from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).limit(1);
  const project = projectRows[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { details: { projectId } });
  requireOwnership(ctx.user!, project.userId);

  const ent = await getUserEntitlements(ctx.user!);
  if (!ent.unlimitedExports && !ent.exportEnabled) {
    throw appError("EXPORT_NOT_ALLOWED", {
      message: `Your ${ent.planCode || "current"} plan does not include manuscript exports, so no export was created.`,
      action: "Upgrade to a plan that includes exports, then try again.",
      details: { planCode: ent.planCode || null },
    });
  }

  // An export of the same project + format that is still running is returned instead of
  // starting a duplicate, so a double click cannot produce two identical files.
  const existing = await db.select().from(exportJobs)
    .where(and(eq(exportJobs.userId, ctx.user!.id), eq(exportJobs.projectId, project.id), eq(exportJobs.format, body.format), inArray(exportJobs.status, ACTIVE_STATUSES)))
    .orderBy(desc(exportJobs.createdAt))
    .limit(1);
  if (existing[0]) {
    return apiOk({ exportJobId: existing[0].id, jobId: null, status: existing[0].status, created: false, reused: true }, ctx.requestId);
  }

  const exportJobId = crypto.randomUUID();
  // The idempotency key is stable for this export record, so a retried request reuses the
  // same queue job instead of enqueueing a second one.
  const idempotencyKey = `export:${exportJobId}`;
  const enqueued = await enqueueJob({
    userId: ctx.user!.id,
    jobType: "DOCUMENT_EXPORT",
    projectId: project.id,
    payload: { projectId: project.id, exportJobId, format: body.format },
    dedupeKey: `export:${project.id}:${body.format}`,
    idempotencyKey,
  });

  // If the queue job already existed (replay), do not create a second export record.
  if (!enqueued.created && enqueued.reused === "idempotency_key") {
    const prev = await db.select().from(exportJobs).where(eq(exportJobs.id, exportJobId)).limit(1);
    if (prev[0]) return apiOk({ exportJobId: prev[0].id, jobId: enqueued.id, status: prev[0].status, created: false, reused: true }, ctx.requestId);
  }

  const [exportJob] = await db.insert(exportJobs).values({
    id: exportJobId,
    userId: ctx.user!.id,
    projectId: project.id,
    storyId: body.storyId ?? null,
    format: body.format,
    status: "pending",
    progress: 0,
  }).returning();

  return apiOk({ exportJobId: exportJob.id, jobId: enqueued.id, status: exportJob.status, created: true }, ctx.requestId);
}, { operation: "creating an export" });
