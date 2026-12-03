import { z } from "zod";
import { withAuth, apiOk, parseBody, requireOwnership, appError } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { projects, stories } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { enqueueJob } from "@/lib/jobs/service";
import { getUserEntitlements } from "@/lib/entitlements";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ projectId: z.string().uuid(), chapterIndex: z.number().int().min(0) });

export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, schema);
  const db = await getDb();
  const projectRows = await db.select().from(projects).where(and(eq(projects.id, body.projectId), isNull(projects.deletedAt))).limit(1);
  const project = projectRows[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { details: { projectId: body.projectId } });
  requireOwnership(ctx.user!, project.userId);

  const ent = await getUserEntitlements(ctx.user!);
  if (!ent.unlimitedGenerations && ent.credits < 1) {
    throw appError("INSUFFICIENT_CREDITS", {
      message: `Generating a chapter costs 1 credit, but your ${ent.planCode || "current"} plan has ${Math.max(0, ent.credits)} left.`,
      action: "Upgrade your plan or wait for your credits to renew, then try again.",
      details: { required: 1, available: Math.max(0, ent.credits), planCode: ent.planCode || null },
    });
  }

  const storyRows = await db.select().from(stories).where(eq(stories.projectId, project.id)).limit(1);
  const { id: realJobId, created, reused } = await enqueueJob({
    userId: ctx.user!.id,
    jobType: "CHAPTER_GENERATION",
    projectId: project.id,
    storyId: storyRows[0]?.id ?? null,
    payload: { projectId: project.id, chapterIndex: body.chapterIndex },
    dedupeKey: `chapter:${project.id}:${body.chapterIndex}`,
    idempotencyKey: `chapter:${project.id}:${body.chapterIndex}`,
  });
  return apiOk({ jobId: realJobId, status: "QUEUED", created, reused: reused ?? null }, ctx.requestId);
}, { operation: "starting chapter generation" });
