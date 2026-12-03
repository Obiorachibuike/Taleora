import { withAuth, apiOk, parseBody, requireOwnership, appError, uuidParam } from "@/lib/api/handler";
import { projectUpdateSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { projects, stories, chapters } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function loadProject(id: string) {
  const db = await getDb();
  const rows = await db.select().from(projects).where(and(eq(projects.id, id), isNull(projects.deletedAt))).limit(1);
  const project = rows[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { details: { projectId: id } });
  return { db, project };
}

export const GET = withAuth(async (req, ctx) => {
  const id = uuidParam(ctx.params.id, "project id");
  const { db, project } = await loadProject(id);
  requireOwnership(ctx.user!, project.userId);
  const storyRows = await db.select().from(stories).where(eq(stories.projectId, id)).limit(1);
  const chapterRows = await db.select().from(chapters).where(and(eq(chapters.projectId, id), isNull(chapters.deletedAt))).orderBy(chapters.index);
  return apiOk({ project, story: storyRows[0] ?? null, chapters: chapterRows }, ctx.requestId);
}, { operation: "reading a project" });

export const PATCH = withAuth(async (req, ctx) => {
  const id = uuidParam(ctx.params.id, "project id");
  const body = await parseBody(req, projectUpdateSchema);
  const { db, project } = await loadProject(id);
  requireOwnership(ctx.user!, project.userId);

  // optimistic concurrency
  if (body.version !== undefined && body.version !== project.version) {
    throw appError("VERSION_CONFLICT", {
      message: `This project was changed elsewhere (you edited version ${body.version}, the latest is version ${project.version}), so your change was not saved.`,
      action: "Reload the project, re-apply your changes and save again.",
      details: { expected: body.version, current: project.version, projectId: project.id },
    });
  }

  const updates: Record<string, unknown> = { version: project.version + 1, updatedAt: new Date() };
  const fields = ["title", "description", "genre", "subgenres", "premise", "tone", "pov", "language", "targetChapters", "targetWordsPerChapter", "totalWordTarget", "themes", "conflict", "endingGoal", "setting", "status"] as const;
  let changed = 0;
  for (const f of fields) {
    if ((body as any)[f] !== undefined) {
      updates[f as string] = (body as any)[f];
      changed++;
    }
  }
  // The API field is `targetAudience`; the column is `audience`.
  if (body.targetAudience !== undefined) {
    updates.audience = body.targetAudience;
    changed++;
  }
  if (changed === 0) {
    throw appError("MISSING_REQUIRED_FIELD", {
      message: "No project fields were provided, so nothing was saved.",
      action: "Change at least one field and save again.",
    });
  }
  const [updated] = await db.update(projects).set(updates).where(eq(projects.id, id)).returning();
  // sync story title if title changed
  if (updates.title) {
    await db.update(stories).set({ title: (updates.title as string), updatedAt: new Date() }).where(eq(stories.projectId, id));
  }
  return apiOk({ project: updated }, ctx.requestId);
}, { operation: "updating a project" });

export const DELETE = withAuth(async (req, ctx) => {
  const id = uuidParam(ctx.params.id, "project id");
  const { db, project } = await loadProject(id);
  requireOwnership(ctx.user!, project.userId);
  await db.update(projects).set({ deletedAt: new Date(), status: "archived", version: project.version + 1 }).where(eq(projects.id, id));
  return apiOk({ deleted: true, projectId: id }, ctx.requestId);
}, { operation: "deleting a project" });
