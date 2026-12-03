import { withAuth, appError } from "@/lib/api/handler";
import { readLocalObject, parseStorageUrl, localObjectPath, type StorageKind } from "@/lib/storage";
import { getDb } from "@/lib/db";
import { files } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import path from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".epub": "application/epub+zip",
  ".txt": "text/plain; charset=utf-8",
};

const KINDS: StorageKind[] = ["avatar", "cover", "export"];

/**
 * Serves locally stored objects. Avatars and covers are public; exports are private and
 * require an authenticated owner.
 */
export const GET = withAuth(async (req, ctx) => {
  const kind = String(ctx.params.kind) as StorageKind;
  if (!KINDS.includes(kind)) {
    throw appError("FILE_NOT_FOUND", { message: "The requested file does not exist." });
  }
  const key = decodeURIComponent(String(ctx.params.key ?? ""));
  const parsed = parseStorageUrl(`/api/v1/files/${kind}/${key}`);
  if (!parsed) {
    throw appError("FILE_PATH_INVALID", { message: "The requested file path is not valid." });
  }
  // Reject a key that would escape the storage root before any lookup happens.
  localObjectPath(kind, key);

  let fileName = path.basename(key);
  if (kind === "export") {
    if (!ctx.user) {
      throw appError("UNAUTHENTICATED", { meta: { reason: "export_download_requires_session" } });
    }
    const db = await getDb();
    const rows = await db.select().from(files).where(eq(files.url, `/api/v1/files/${kind}/${key}`)).limit(1);
    const file = rows[0];
    if (!file) {
      throw appError("FILE_NOT_FOUND", { message: "The exported file does not exist.", action: "Generate the export again." });
    }
    if (file.userId !== ctx.user.id && ctx.user!.role !== "ADMIN" && ctx.user!.role !== "SUPER_ADMIN") {
      throw appError("RESOURCE_OWNERSHIP_REQUIRED", { meta: { userId: ctx.user.id, ownerId: file.userId } });
    }
    if (file.fileName) fileName = file.fileName;
  }

  const buffer = await readLocalObject(kind, key);
  const ext = path.extname(key).toLowerCase();
  const headers: Record<string, string> = {
    "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
    "Content-Length": String(buffer.length),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": kind === "export" ? "private, no-store" : "public, max-age=86400, immutable",
  };
  if (kind === "export") {
    headers["Content-Disposition"] = `attachment; filename="${fileName.replace(/["\\\r\n]/g, "_")}"`;
  }
  return new Response(new Uint8Array(buffer), { status: 200, headers });
}, { allowAnonymous: true, operation: "serving a stored file" });
