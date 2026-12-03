import { withAuth, apiOk, parseBody, requireOwnership, appError, uuidParam } from "@/lib/api/handler";
import { chapterUpdateSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { projects, chapters, chapterVersions, stories } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function loadProjectAndChapter(projectId: string, chapterId: string) {
  const db = await getDb();
  const projectRows = await db.select().from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).limit(1);
  const project = projectRows[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { details: { projectId } });
  const chapterRows = await db.select().from(chapters).where(and(eq(chapters.id, chapterId), eq(chapters.projectId, project.id), isNull(chapters.deletedAt))).limit(1);
  const chapter = chapterRows[0];
  if (!chapter) throw appError("CHAPTER_NOT_FOUND", { details: { projectId, chapterId } });
  return { db, project, chapter };
}

export const GET = withAuth(async (req, ctx) => {
  const projectId = uuidParam(ctx.params.id, "project id");
  const chapterId = uuidParam(ctx.params.chapterId, "chapter id");
  const { project, chapter } = await loadProjectAndChapter(projectId, chapterId);
  requireOwnership(ctx.user!, project.userId);
  return apiOk({ chapter }, ctx.requestId);
}, { operation: "reading a chapter" });

export const PATCH = withAuth(async (req, ctx) => {
  const projectId = uuidParam(ctx.params.id, "project id");
  const chapterId = uuidParam(ctx.params.chapterId, "chapter id");
  const { db, project, chapter } = await loadProjectAndChapter(projectId, chapterId);
  requireOwnership(ctx.user!, project.userId);
  const body = await parseBody(req, chapterUpdateSchema);
  if (body.version !== chapter.version) {
    throw appError("VERSION_CONFLICT", {
      message: `This chapter was changed elsewhere (you edited version ${body.version}, the latest is version ${chapter.version}), so your change was not saved.`,
      action: "Reload the chapter, re-apply your changes and save again.",
      details: { expected: body.version, current: chapter.version, chapterId: chapter.id },
    });
  }
  if (body.title === undefined && body.content === undefined) {
    throw appError("MISSING_REQUIRED_FIELD", {
      message: "No chapter fields were provided, so nothing was saved.",
      action: "Change the title or the content and save again.",
    });
  }

  const updates: Record<string, unknown> = { version: chapter.version + 1, updatedAt: new Date() };
  if (body.title !== undefined) updates.title = body.title;
  if (body.content !== undefined) {
    updates.content = body.content;
    updates.wordCount = body.content.trim() ? body.content.trim().split(/\s+/).filter(Boolean).length : 0;
    updates.status = body.content.trim() ? "edited" : chapter.status;
  }
  // Keep the previous text as a version. A conflict here means the snapshot already exists
  // (a retried save), so it is skipped rather than failing the update.
  await db.insert(chapterVersions).values({
    id: crypto.randomUUID(),
    chapterId: chapter.id,
    version: chapter.version,
    title: chapter.title,
    content: chapter.content,
    source: "manual",
  }).onConflictDoNothing();
  const [updated] = await db.update(chapters).set(updates).where(eq(chapters.id, chapter.id)).returning();
  await recomputeProject(db, project.id);
  return apiOk({ chapter: updated }, ctx.requestId);
}, { operation: "saving a chapter" });

export const DELETE = withAuth(async (req, ctx) => {
  const projectId = uuidParam(ctx.params.id, "project id");
  const chapterId = uuidParam(ctx.params.chapterId, "chapter id");
  const { db, project, chapter } = await loadProjectAndChapter(projectId, chapterId);
  requireOwnership(ctx.user!, project.userId);
  await db.update(chapters).set({ deletedAt: new Date() }).where(eq(chapters.id, chapter.id));
  await recomputeProject(db, project.id);
  return apiOk({ deleted: true, chapterId: chapter.id }, ctx.requestId);
}, { operation: "deleting a chapter" });

async function recomputeProject(db: any, projectId: string) {
  const rows = await db.select({ wordCount: chapters.wordCount }).from(chapters).where(and(eq(chapters.projectId, projectId), isNull(chapters.deletedAt)));
  const totalWords = rows.reduce((s: number, c: any) => s + (c.wordCount ?? 0), 0);
  const storyRows = await db.select().from(stories).where(eq(stories.projectId, projectId)).limit(1);
  if (storyRows[0]) await db.update(stories).set({ wordCount: totalWords, updatedAt: new Date() }).where(eq(stories.id, storyRows[0].id));
}
