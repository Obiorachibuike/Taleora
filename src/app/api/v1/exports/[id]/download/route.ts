import { withAuth, requireOwnership, appError, uuidParam } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { exportJobs, files } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { readLocalObject, parseStorageUrl } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth(async (req, ctx) => {
  const id = uuidParam(ctx.params.id, "export id");
  const db = await getDb();
  const rows = await db.select().from(exportJobs).where(eq(exportJobs.id, id)).limit(1);
  const job = rows[0];
  if (!job) throw appError("EXPORT_JOB_NOT_FOUND", { details: { exportJobId: id } });
  requireOwnership(ctx.user!, job.userId);

  if (!job.fileId) {
    const status = String(job.status ?? "").toLowerCase();
    if (status === "failed" || status === "cancelled") {
      throw appError("EXPORT_GENERATION_FAILED", {
        message: `This export ${status === "cancelled" ? "was cancelled" : "failed"}, so there is no file to download.`,
        action: "Start a new export and download it once it completes.",
        details: { exportJobId: job.id, status: job.status, reason: job.errorMessage ?? null },
      });
    }
    throw appError("EXPORT_NOT_READY", {
      message: `This export is ${status === "completed" ? "complete but has no file attached" : `still ${status || "in progress"}`}, so it cannot be downloaded yet.`,
      action: "Wait for the export to finish, then download it again.",
      details: { exportJobId: job.id, status: job.status, progress: job.progress ?? 0 },
    });
  }

  const fileRows = await db.select().from(files).where(eq(files.id, job.fileId)).limit(1);
  const file = fileRows[0];
  if (!file) throw appError("EXPORT_FILE_NOT_FOUND", { details: { exportJobId: job.id, fileId: job.fileId } });

  const fileName = (file.fileName ?? `export.${job.format}`).replace(/["\\\r\n]/g, "_");
  const contentType = file.mimeType ?? "application/octet-stream";

  if (file.provider === "local") {
    const parsed = parseStorageUrl(file.url);
    if (!parsed || parsed.kind !== "export") {
      throw appError("FILE_PATH_INVALID", {
        message: "The stored export file path is not valid, so the file cannot be read.",
        action: "Generate the export again.",
        meta: { exportJobId: job.id, fileId: file.id, storedUrl: file.url },
      });
    }
    const buffer = await readLocalObject("export", parsed.key);
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(buffer.length),
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  }

  // Remote storage: only redirect to an absolute https URL — never to another scheme or host
  // that the stored value could have been tampered into.
  let remote: URL;
  try {
    remote = new URL(file.url);
  } catch {
    throw appError("FILE_PATH_INVALID", { message: "The stored export URL is not valid, so the file cannot be downloaded.", meta: { exportJobId: job.id, fileId: file.id } });
  }
  if (remote.protocol !== "https:") {
    throw appError("FILE_PATH_INVALID", { message: "The stored export URL does not use https, so the file cannot be downloaded.", meta: { exportJobId: job.id, fileId: file.id, protocol: remote.protocol } });
  }
  return Response.redirect(remote.toString(), 302);
}, { operation: "downloading an export" });
