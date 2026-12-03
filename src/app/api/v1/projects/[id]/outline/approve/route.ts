import { withAuth, apiOk, requireOwnership, parseBody, appError, uuidParam } from "@/lib/api/handler";
import { outlineApproveSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { projects, storyOutlines, stories } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (req, ctx) => {
  const projectId = uuidParam(ctx.params.id, "project id");
  const body = await parseBody(req, outlineApproveSchema);
  const db = await getDb();
  const projectRows = await db.select().from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).limit(1);
  const project = projectRows[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { details: { projectId } });
  requireOwnership(ctx.user!, project.userId);
  const rows = await db.select().from(storyOutlines).where(eq(storyOutlines.projectId, project.id)).limit(1);
  const outline = rows[0];
  if (!outline) throw appError("OUTLINE_NOT_FOUND", { details: { projectId: project.id } });

  if (body.version !== undefined && body.version !== outline.version) {
    throw appError("VERSION_CONFLICT", {
      message: `This outline was changed elsewhere (you approved version ${body.version}, the latest is version ${outline.version}), so the approval was not applied.`,
      action: "Reload the outline, review the latest version and approve it again.",
      details: { expected: body.version, current: outline.version, outlineId: outline.id },
    });
  }
  if (outline.status === "approved") {
    return apiOk({ outline, alreadyApproved: true }, ctx.requestId);
  }

  const [updatedOutline] = await db.update(storyOutlines)
    .set({ status: "approved", updatedAt: new Date(), version: outline.version + 1 })
    .where(eq(storyOutlines.id, outline.id))
    .returning();
  await db.update(projects).set({ status: "in_progress", updatedAt: new Date() }).where(eq(projects.id, project.id));
  const storyRows = await db.select().from(stories).where(eq(stories.projectId, project.id)).limit(1);
  if (storyRows[0]) await db.update(stories).set({ status: "writing", updatedAt: new Date() }).where(eq(stories.id, storyRows[0].id));
  return apiOk({ outline: updatedOutline ?? { ...outline, status: "approved", version: outline.version + 1 }, alreadyApproved: false }, ctx.requestId);
}, { operation: "approving the outline" });
