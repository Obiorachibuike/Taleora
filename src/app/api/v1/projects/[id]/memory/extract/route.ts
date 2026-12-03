import { z } from "zod";
import { withAuth, apiOk, parseBody, requireOwnership, appError, uuidParam } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { projects, chapters } from "@/lib/db/schema";
import { and, desc, eq, isNull } from "drizzle-orm";
import { heuristicExtract, persistExtraction, saveChapterSummary } from "@/lib/memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ chapterId: z.string().uuid().optional() });

export const POST = withAuth(async (req, ctx) => {
  const projectId = uuidParam(ctx.params.id, "project id");
  const body = await parseBody(req, schema);
  const db = await getDb();
  const projectRows = await db.select().from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletedAt))).limit(1);
  const project = projectRows[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { details: { projectId } });
  requireOwnership(ctx.user!, project.userId);

  let target: any | undefined;
  if (body.chapterId) {
    const rows = await db.select().from(chapters).where(and(eq(chapters.id, body.chapterId), eq(chapters.projectId, project.id), isNull(chapters.deletedAt))).limit(1);
    target = rows[0];
    if (!target) throw appError("CHAPTER_NOT_FOUND", { message: "The chapter to extract memory from does not exist in this project.", details: { projectId, chapterId: body.chapterId } });
  } else {
    const chRows = await db.select().from(chapters).where(and(eq(chapters.projectId, project.id), isNull(chapters.deletedAt))).orderBy(desc(chapters.index)).limit(2);
    target = chRows.find((c: any) => c.content?.trim()) ?? chRows[0];
  }
  if (!target || !target.content?.trim()) {
    throw appError("MEMORY_NO_CONTENT", {
      message: body.chapterId
        ? "That chapter has no text yet, so there is nothing to extract."
        : "This project has no chapter with text yet, so there is nothing to extract.",
      action: "Write or generate a chapter first, then extract memory.",
      details: { projectId: project.id, chapterId: target?.id ?? null },
    });
  }

  const extraction = heuristicExtract(target.content, target.index);
  const counts = await persistExtraction(project.id, target.index, extraction, ctx.user!.id);
  await saveChapterSummary(project.id, target.index, (extraction.events[0]?.summary ?? target.content.slice(0, 300)), [], []);
  return apiOk({ ...counts, extractedFromChapter: target.id, chapterIndex: target.index }, ctx.requestId);
}, { operation: "extracting story memory" });
