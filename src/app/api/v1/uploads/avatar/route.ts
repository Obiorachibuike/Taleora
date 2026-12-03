import { withAuth, apiOk, parseBody, appError } from "@/lib/api/handler";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { storeObject } from "@/lib/storage";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_AVATAR_BYTES = 4 * 1024 * 1024;

/** Raster formats only — SVG is rejected because it can carry scripts. */
const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const schema = z.object({ url: z.string().min(1, "An image URL or data URL is required.") });

/**
 * Avatar upload.
 * - https:// URLs: stored as-is.
 * - data: URLs: validated (type, size, magic bytes) and stored through the storage layer.
 */
export const POST = withAuth(async (req, ctx) => {
  const body = await parseBody(req, schema);
  const url = body.url.trim();
  if (url.length > 5_500_000) {
    throw appError("AVATAR_TOO_LARGE", {
      message: "The avatar image exceeds the 4 MB limit, so it was not uploaded.",
      action: "Resize or compress the image and upload it again.",
      details: { maxBytes: MAX_AVATAR_BYTES },
    });
  }

  const db = await getDb();

  if (url.startsWith("https://")) {
    await db.update(users).set({ avatarUrl: url, updatedAt: new Date() }).where(eq(users.id, ctx.user!.id));
    return apiOk({ avatarUrl: url }, ctx.requestId);
  }
  if (url.startsWith("http://")) {
    throw appError("AVATAR_INVALID", {
      message: "Avatar URLs must use https:// so the image is loaded over an encrypted connection.",
      action: "Use an https:// image URL, or upload the image file instead.",
      details: { fields: [{ field: "url", message: "http:// URLs are not accepted." }] },
    });
  }

  if (url.startsWith("data:image/")) {
    const m = /^data:(image\/[\w+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(url);
    if (!m) {
      throw appError("AVATAR_INVALID_DATA", {
        message: "The image data URL is not in the expected format (data:image/<type>;base64,<data>).",
        action: "Choose a different image file and upload it again.",
        details: { fields: [{ field: "url", message: "Malformed image data URL." }] },
      });
    }
    const mime = m[1].toLowerCase();
    const ext = MIME_EXT[mime];
    if (!ext) {
      throw appError("FILE_UNSUPPORTED_FORMAT", {
        message: `The image type "${mime}" is not supported for avatars. Supported types: ${Object.keys(MIME_EXT).join(", ")}.`,
        action: "Upload a PNG, JPEG, WebP or GIF image.",
        details: { fields: [{ field: "url", message: `Unsupported image type: ${mime}.` }], supported: Object.keys(MIME_EXT) },
      });
    }
    const buf = Buffer.from(m[2], "base64");
    if (buf.length === 0) {
      throw appError("AVATAR_INVALID_DATA", {
        message: "The uploaded image contained no data, so it was not stored.",
        action: "Choose a different image file and upload it again.",
      });
    }
    if (buf.length > MAX_AVATAR_BYTES) {
      throw appError("AVATAR_TOO_LARGE", {
        message: `The avatar image is ${(buf.length / (1024 * 1024)).toFixed(1)} MB, which exceeds the 4 MB limit, so it was not uploaded.`,
        action: "Resize or compress the image and upload it again.",
        details: { maxBytes: MAX_AVATAR_BYTES, sizeBytes: buf.length },
      });
    }
    if (!magicOk(buf, ext)) {
      throw appError("AVATAR_TYPE_MISMATCH", {
        message: `The uploaded file is not a valid ${mime} image: its contents do not match the declared type.`,
        action: "Upload a valid PNG, JPEG, WebP or GIF image.",
      });
    }
    const stored = await storeObject({ kind: "avatar", ownerId: ctx.user!.id, fileName: `avatar.${ext}`, mimeType: mime, buffer: buf });
    await db.update(users).set({ avatarUrl: stored.url, updatedAt: new Date() }).where(eq(users.id, ctx.user!.id));
    return apiOk({ avatarUrl: stored.url, provider: stored.provider }, ctx.requestId);
  }

  throw appError("AVATAR_INVALID", {
    message: "Only https:// image URLs and uploaded image data are accepted for avatars.",
    action: "Upload an image file, or enter an https:// image URL.",
    details: { fields: [{ field: "url", message: "url must be an https:// URL or an image data URL." }] },
  });
}, { operation: "uploading an avatar" });

function magicOk(buf: Buffer, ext: string): boolean {
  const head = buf.subarray(0, 4);
  if (ext === "png") return head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  if (ext === "jpg") return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  if (ext === "gif") return buf.subarray(0, 3).toString("utf8") === "GIF";
  if (ext === "webp") return buf.subarray(0, 4).toString("utf8") === "RIFF" && buf.subarray(8, 12).toString("utf8") === "WEBP";
  return false;
}
