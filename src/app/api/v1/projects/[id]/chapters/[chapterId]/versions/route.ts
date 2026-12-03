import { withAuth, apiOk, requireOwnership, appError, uuidParam } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { projects, chapters, chapterVersions } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  const projectId = uuidParam(ctx.params.id, "project id");
  const chapterId = uuidParam(ctx.params.chapterId, "chapter id");
  const db = await getDb();
  const projectRows = await db.select().from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).limit(1);
  const project = projectRows[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { details: { projectId } });
  requireOwnership(ctx.user!, project.userId);
  const chapterRows = await db.select().from(chapters).where(and(eq(chapters.id, chapterId), eq(chapters.projectId, project.id), isNull(chapters.deletedAt))).limit(1);
  const chapter = chapterRows[0];
  if (!chapter) throw appError("CHAPTER_NOT_FOUND", { details: { projectId, chapterId } });
  const versions = await db.select().from(chapterVersions).where(eq(chapterVersions.chapterId, chapter.id)).orderBy(chapterVersions.version);
  return apiOk({ chapter, versions }, ctx.requestId);
}, { operation: "listing chapter versions" });
