/**
 * Worker processors — one function per job type.
 *
 * Each processor returns a small summary that is stored in `generation_jobs.result`.
 * Failures throw an AppError; the worker records the client-safe message, the error
 * code and the reference ID, and decides whether a retry can succeed.
 *
 * Domain records (humanization jobs, export jobs) are updated to a precise failed state
 * when their processor fails, so a user never sees a job stuck at "processing".
 */
import { getDb } from "@/lib/db";
import {
  projects, chapters, humanizationJobs, humanizationChunks, humanizationChanges,
  humanizationVersions, exportJobs, files, storyOutlines,
} from "@/lib/db/schema";
import { and, eq, isNull, desc } from "drizzle-orm";
import { executeHumanize, executeImage, executeText } from "@/lib/ai/router";
import { runHumanizationPipeline, buildChunks } from "@/lib/humanization/pipeline";
import { generateOutline, saveOutline, generateChapter, generateCharacterProfile, continueChapter } from "@/lib/stories";
import { heuristicExtract, persistExtraction, saveChapterSummary } from "@/lib/memory";
import { buildExport } from "@/lib/exports";
import { log } from "@/lib/logging";
import { enqueueJob, recordJobEvent, updateJobProgress } from "@/lib/jobs/service";
import { storeObject } from "@/lib/storage";
import { appError, isAppError, toAppError } from "@/lib/errors";
import crypto from "node:crypto";

function requirePayloadString(job: any, key: string, jobType: string): string {
  const value = job?.payload?.[key];
  if (typeof value !== "string" || value.length === 0) {
    throw appError("JOB_PAYLOAD_INVALID", {
      message: `This ${jobType} job cannot run because its payload is missing "${key}".`,
      action: "Start a new generation from the project page.",
      meta: { jobId: job?.id ?? null, jobType, missingKey: key },
    });
  }
  return value;
}

/** Store a client-safe failure on a domain record (humanization / export job). */
async function markDomainJobFailed(table: "humanization" | "export", id: string, err: unknown, operation: string) {
  const appErr = isAppError(err) ? err : toAppError(err, { operation });
  const message = `${appErr.message} (Reference ID: ${appErr.referenceId})`.slice(0, 1000);
  try {
    const db = await getDb();
    if (table === "humanization") {
      await db.update(humanizationJobs).set({ status: "failed", errorMessage: message, currentStage: "failed", updatedAt: new Date(), completedAt: new Date() }).where(eq(humanizationJobs.id, id));
    } else {
      await db.update(exportJobs).set({ status: "failed", errorMessage: message, completedAt: new Date() }).where(eq(exportJobs.id, id));
    }
  } catch (updateErr) {
    log.error("could not record the failure on the domain job", { table, id, code: appErr.code, err: String(updateErr) });
  }
  return appErr;
}

export async function processOutlineGeneration(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "outline generation");
  const { outline, configVersion } = await generateOutline(projectId);
  await saveOutline(projectId, outline, configVersion);
  return { outlineId: outline.title, chapters: outline.chaptersMeta.length };
}

export async function processChapterGeneration(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "chapter generation");
  const chapterIndex = job.payload?.chapterIndex;
  if (!Number.isInteger(chapterIndex) || chapterIndex < 0) {
    throw appError("JOB_PAYLOAD_INVALID", {
      message: "This chapter generation job cannot run because its payload has no valid chapter index.",
      action: "Start a new generation from the project page.",
      meta: { jobId: job?.id ?? null, jobType: "CHAPTER_GENERATION", missingKey: "chapterIndex" },
    });
  }
  const { chapter, memoryCounts } = await generateChapter(projectId, chapterIndex);
  return { chapterId: chapter.id, chapterIndex, memoryCounts };
}

export async function processContinueWriting(job: any): Promise<Record<string, unknown>> {
  const chapterId = requirePayloadString(job, "chapterId", "continue writing");
  const { chapter, addedText } = await continueChapter(chapterId, "worker");
  return { chapterId: chapter.id, addedWords: addedText.trim().split(/\s+/).filter(Boolean).length };
}

export async function processHumanization(job: any): Promise<Record<string, unknown>> {
  const humanizationJobId = requirePayloadString(job, "humanizationJobId", "humanization");

  const db = await getDb();
  const rows = await db.select().from(humanizationJobs).where(eq(humanizationJobs.id, humanizationJobId)).limit(1);
  const hj = rows[0];
  if (!hj) {
    throw appError("HUMANIZATION_JOB_NOT_FOUND", {
      message: "The humanization job this generation refers to no longer exists, so there is nothing to rewrite.",
      meta: { humanizationJobId },
    });
  }
  if (hj.status === "cancelled") {
    throw appError("JOB_CANCELLED", { message: "This humanization was cancelled before it started, so nothing was generated.", meta: { humanizationJobId } });
  }

  // A previous attempt may have left chunk rows behind: a retry must start clean.
  await db.delete(humanizationChunks).where(eq(humanizationChunks.jobId, hj.id));
  await db.update(humanizationJobs).set({ status: "processing", currentStage: "queued", progress: 5, errorMessage: null, updatedAt: new Date() }).where(eq(humanizationJobs.id, hj.id));
  await updateJobProgress(job.id, 5, "queued");

  try {
    const chunks = buildChunks(hj.originalText);
    await db.update(humanizationJobs).set({ chunkCount: chunks.length, completedChunks: 0, currentStage: "planning" }).where(eq(humanizationJobs.id, hj.id));
    await db.insert(humanizationChunks).values(chunks.map((c: any) => ({ id: crypto.randomUUID(), jobId: hj.id, index: c.index, stableKey: c.stableKey, text: c.text, charCount: c.charCount, status: "pending" })));

    let completed = 0;
    const context: any = {};
    if (hj.projectId) {
      try {
        const { retrieveContext } = await import("@/lib/memory");
        context.storyContext = await retrieveContext(hj.projectId, { maxChars: 4000 });
      } catch (err) {
        // Story memory is optional context: its absence must not fail the rewrite, but it is recorded.
        log.warn("story memory context unavailable for humanization", { humanizationJobId: hj.id, projectId: hj.projectId, err: String(err) });
      }
    }

    const result = await runHumanizationPipeline(
      { text: hj.originalText, mode: hj.mode, intensity: hj.intensity, context },
      async (text) => {
        // Honour a cancellation requested while the job was queued or between chunks.
        const fresh = (await db.select({ cancelRequestedAt: humanizationJobs.cancelRequestedAt }).from(humanizationJobs).where(eq(humanizationJobs.id, hj.id)).limit(1))[0];
        if (fresh?.cancelRequestedAt) {
          throw appError("JOB_CANCELLED", { message: "This humanization was cancelled while it was running.", meta: { humanizationJobId: hj.id } });
        }
        const { result: out } = await executeHumanize("HUMANIZATION", {
          text,
          mode: hj.mode,
          intensity: hj.intensity,
          context: { storyTitle: context.storyContext?.slice(0, 200) },
        });
        return { text: out.text, usage: out.usage };
      },
      {
        onProgress: async (p) => {
          const stage = p.stage;
          const progress = Math.max(5, Math.min(95, p.progress));
          await updateJobProgress(job.id, progress, stage);
          await db.update(humanizationJobs).set({ progress, currentStage: stage, updatedAt: new Date() }).where(eq(humanizationJobs.id, hj.id));
        },
        onChunkStatus: async (index, status) => {
          await db.update(humanizationChunks).set({ status: status === "processing" ? "processing" : status === "completed" ? "completed" : "failed", startedAt: new Date() }).where(and(eq(humanizationChunks.jobId, hj.id), eq(humanizationChunks.index, index)));
          if (status === "completed") {
            completed++;
            await db.update(humanizationJobs).set({ completedChunks: completed }).where(eq(humanizationJobs.id, hj.id));
          }
        },
      }
    );

    // write versions, changes, warnings
    const { text: rewritten } = result;
    const maxVersion = await db.select().from(humanizationVersions).where(eq(humanizationVersions.jobId, hj.id)).orderBy(desc(humanizationVersions.version)).limit(1);
    const nextVersion = (maxVersion[0]?.version ?? 0) + 1;
    await db.insert(humanizationVersions).values({ id: crypto.randomUUID(), jobId: hj.id, version: nextVersion, text: rewritten, source: "ai" });

    // per-chunk changes
    for (const ch of result.chunks) {
      const chunkRow = await db.select().from(humanizationChunks).where(and(eq(humanizationChunks.jobId, hj.id), eq(humanizationChunks.index, ch.index))).limit(1);
      const originalChunk = chunkRow[0]?.text ?? "";
      const after = rewritten.split(/\n\n/)[ch.index] ?? "";
      if (originalChunk && after && originalChunk !== after) {
        await db.insert(humanizationChanges).values({
          id: crypto.randomUUID(),
          jobId: hj.id,
          chunkIndex: ch.index,
          type: "paragraph",
          beforeText: originalChunk,
          afterText: after,
          accepted: null,
        });
      }
    }

    const partial = completed < chunks.length;
    await db.update(humanizationJobs).set({
      status: "completed",
      progress: 100,
      currentStage: partial ? "completed_with_warnings" : "completed",
      analysis: result.analysis,
      plan: { chunks: result.chunks.length, warnings: result.warnings.length, completedChunks: completed },
      resultText: rewritten,
      changes: result.changedParagraphs,
      warnings: result.warnings,
      wordCountBefore: result.wordCountBefore,
      wordCountAfter: result.wordCountAfter,
      completedChunks: completed,
      completedAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(humanizationJobs.id, hj.id));

    await updateJobProgress(job.id, 100, "completed");
    return {
      jobId: hj.id,
      version: nextVersion,
      wordCountBefore: result.wordCountBefore,
      wordCountAfter: result.wordCountAfter,
      chunks: result.chunks.length,
      completedChunks: completed,
      warnings: result.warnings.length,
      partial,
    };
  } catch (err) {
    const appErr = await markDomainJobFailed("humanization", hj.id, err, "humanizing text");
    if (appErr.code === "JOB_CANCELLED") {
      await db.update(humanizationJobs).set({ status: "cancelled", currentStage: "cancelled", errorMessage: null, completedAt: new Date() }).where(eq(humanizationJobs.id, hj.id));
    }
    throw appErr;
  }
}

export async function processCharacterGeneration(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "character generation");
  const character = await generateCharacterProfile(projectId, job.payload?.name, job.payload?.hints);
  return { characterId: character.id, name: character.name };
}

export async function processMemoryExtraction(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "memory extraction");
  const db = await getDb();
  const rows = await db.select().from(chapters).where(and(eq(chapters.projectId, projectId), isNull(chapters.deletedAt))).orderBy(desc(chapters.index)).limit(1);
  const chapter = rows[0];
  if (!chapter || !chapter.content) {
    throw appError("MEMORY_NO_CONTENT", {
      message: "There is no chapter with content to extract memory from, so nothing was extracted.",
      action: "Write or generate a chapter first, then extract memory.",
      meta: { projectId },
    });
  }
  const extraction = heuristicExtract(chapter.content, chapter.index);
  const counts = await persistExtraction(projectId, chapter.index, extraction, "worker");
  await saveChapterSummary(projectId, chapter.index, extraction.events[0]?.summary ?? chapter.content.slice(0, 300), [], []);
  return { chapterId: chapter.id, ...counts };
}

export async function processContinuityCheck(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "continuity check");
  const db = await getDb();
  const rows = await db.select().from(chapters).where(and(eq(chapters.projectId, projectId), isNull(chapters.deletedAt))).orderBy(desc(chapters.index)).limit(1);
  const chapter = rows[0];
  if (!chapter || !chapter.content) {
    throw appError("MEMORY_NO_CONTENT", {
      message: "There is no chapter with content to check for continuity, so no check was run.",
      action: "Write or generate a chapter first, then run the continuity check.",
      meta: { projectId },
    });
  }
  const { checkContinuity } = await import("@/lib/memory");
  const flags = await checkContinuity(projectId, chapter.content);
  return { chapterId: chapter.id, flags };
}

export async function processStoryAnalysis(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "story analysis");
  const db = await getDb();
  const rows = await db.select().from(chapters).where(and(eq(chapters.projectId, projectId), isNull(chapters.deletedAt)));
  const content = rows.map((c: any) => c.content).join("\n");
  if (!content.trim()) {
    throw appError("MEMORY_NO_CONTENT", {
      message: "This project has no chapter content to analyze, so no analysis was produced.",
      action: "Write or generate at least one chapter first.",
      meta: { projectId },
    });
  }
  const { result } = await executeText("STORY_ANALYSIS", {
    system: "You are a professional developmental editor.",
    prompt: `Analyze this draft. Report: 1) plot structure, 2) character consistency, 3) tone consistency, 4) suggestions. Be honest and specific.\n\n${content.slice(0, 16000)}`,
    maxTokens: 3072,
    temperature: 0.7,
  });
  return { analysis: result.text };
}

/**
 * STORY_GENERATION = sequential chapter generation. This worker step generates one
 * chapter and re-enqueues itself while chapters remain.
 *
 * The next index is the lowest chapter index below the target that is not completed, so
 * a retry or a manually added draft chapter can never cause an existing chapter to be
 * generated (and overwritten) twice.
 */
export async function processStoryGeneration(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "story generation");
  const db = await getDb();
  const project = (await db.select().from(projects).where(eq(projects.id, projectId)).limit(1))[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { meta: { projectId } });

  const all = await db.select().from(chapters).where(and(eq(chapters.projectId, projectId), isNull(chapters.deletedAt)));
  const byIndex = new Map<number, any>(all.map((c: any) => [c.index, c]));

  let target = project.targetChapters ?? 0;
  if (!target) {
    const outline = (await db.select().from(storyOutlines).where(eq(storyOutlines.projectId, projectId)).limit(1))[0];
    target = outline?.chaptersMeta?.length ?? 0;
  }
  if (!target) {
    throw appError("JOB_PAYLOAD_INVALID", {
      message: "This project has no target chapter count and no outline, so there is no way to know how many chapters to generate.",
      action: "Set the target number of chapters on the project, or generate and approve an outline first.",
      meta: { projectId },
    });
  }

  let nextIndex = -1;
  for (let i = 0; i < target; i++) {
    const existing = byIndex.get(i);
    if (!existing || existing.status !== "completed") {
      nextIndex = i;
      break;
    }
  }
  if (nextIndex === -1) {
    return { status: "nothing_to_do", chapters: all.length };
  }

  const { chapter } = await generateChapter(projectId, nextIndex);
  if (nextIndex + 1 < target) {
    await enqueueJob({
      userId: project.userId,
      jobType: "STORY_GENERATION",
      projectId,
      payload: { projectId, chapterIndex: nextIndex + 1 },
      dedupeKey: `story:${projectId}:${nextIndex + 1}`,
      idempotencyKey: `story:${projectId}:${nextIndex + 1}`,
    });
  }
  return { chapterId: chapter.id, chapterIndex: nextIndex };
}

export async function processExport(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "export");
  const exportJobId = requirePayloadString(job, "exportJobId", "export");
  const format = typeof job.payload?.format === "string" ? job.payload.format : "txt";

  const db = await getDb();
  const project = (await db.select().from(projects).where(eq(projects.id, projectId)).limit(1))[0];
  if (!project) {
    const err = appError("PROJECT_NOT_FOUND", { meta: { projectId } });
    await markDomainJobFailed("export", exportJobId, err, "exporting the manuscript");
    throw err;
  }
  const rows = await db.select().from(chapters).where(and(eq(chapters.projectId, projectId), isNull(chapters.deletedAt))).orderBy(chapters.index);

  try {
    const output = await buildExport({
      title: project.title,
      author: "Taleora Reader",
      chapters: rows.map((c: any) => ({ title: c.title, content: c.content })),
      format: format as any,
    });

    const stored = await storeObject({ kind: "export", ownerId: projectId, fileName: output.fileName, mimeType: output.mimeType, buffer: output.buffer });

    const [file] = await db.insert(files).values({
      id: crypto.randomUUID(),
      userId: project.userId,
      projectId,
      kind: "export",
      provider: stored.provider,
      url: stored.url,
      key: stored.key,
      fileName: output.fileName,
      mimeType: output.mimeType,
      sizeBytes: output.buffer.length,
      metadata: { exportJobId, fileHash: output.fileHash },
    }).returning();

    await db.update(exportJobs).set({
      status: "completed",
      progress: 100,
      fileId: file.id,
      errorMessage: null,
      completedAt: new Date(),
    }).where(eq(exportJobs.id, exportJobId));

    return { exportJobId, fileId: file.id, fileName: output.fileName, sizeBytes: output.buffer.length, provider: stored.provider };
  } catch (err) {
    throw await markDomainJobFailed("export", exportJobId, err, "exporting the manuscript");
  }
}

export async function processCoverGeneration(job: any): Promise<Record<string, unknown>> {
  const projectId = requirePayloadString(job, "projectId", "cover generation");
  const prompt = requirePayloadString(job, "prompt", "cover generation");
  const db = await getDb();
  const project = (await db.select().from(projects).where(eq(projects.id, projectId)).limit(1))[0];
  if (!project) throw appError("PROJECT_NOT_FOUND", { meta: { projectId } });

  const { result, model, providerName } = await executeImage("IMAGE_GENERATION", { prompt, size: "1024x1536" });

  let url = result.url;
  if (!url && result.base64) {
    const buffer = Buffer.from(result.base64, "base64");
    const stored = await storeObject({ kind: "cover", ownerId: projectId, fileName: `cover-${Date.now()}.png`, mimeType: "image/png", buffer });
    url = stored.url;
  }
  if (!url) {
    throw appError("AI_IMAGE_GENERATION_FAILED", {
      message: "The image provider returned neither an image URL nor image data, so no cover was created.",
      action: "Try again. If this keeps happening, verify that the assigned model supports image generation.",
      meta: { projectId, aiModel: model, aiProvider: providerName },
    });
  }

  await db.update(projects).set({ coverImageUrl: url, coverVersion: (project.coverVersion ?? 1) + 1, updatedAt: new Date() }).where(eq(projects.id, projectId));
  await recordJobEvent(job.id, "cover:stored", { projectId });
  return { projectId, coverUrl: url, model, providerName };
}

export async function processStoryAnalysisJob(job: any) {
  return processStoryAnalysis(job);
}
