/**
 * Object storage for generated files (exports, covers, avatars).
 *
 * Two providers:
 *   - `local`      — files under TALEORA_STORAGE_DIR (default ./.taleora/storage).
 *                    Works when the web server and the worker share a filesystem.
 *   - `cloudinary` — signed REST upload; used automatically when CLOUDINARY_CLOUD_NAME,
 *                    CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET are all configured.
 *
 * Serverless runtimes (Vercel functions) do not share a filesystem between invocations
 * or with the worker, so local storage is refused there with an explicit configuration
 * error instead of writing a file that can never be read back.
 *
 * Every failure is classified: missing configuration, rejected credentials, provider
 * outage, unsupported runtime.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { appError } from "@/lib/errors";
import { log } from "@/lib/logging";

export type StorageKind = "avatar" | "cover" | "export";

export interface StoredObject {
  provider: "local" | "cloudinary";
  /** URL the client should use to fetch the object. */
  url: string;
  /** Storage key (relative path for local, public_id for Cloudinary). */
  key: string;
  sizeBytes: number;
  mimeType: string;
}

const KIND_DIR: Record<StorageKind, string> = { avatar: "avatars", cover: "covers", export: "exports" };

export function storageRoot(): string {
  const configured = process.env.TALEORA_STORAGE_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(process.cwd(), ".taleora", "storage");
}

function isServerless(): boolean {
  return !!process.env.VERCEL || !!process.env.AWS_LAMBDA_FUNCTION_NAME;
}

export function cloudinaryConfig(): { cloudName: string; apiKey: string; apiSecret: string } | null {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
  if (cloudName && apiKey && apiSecret) return { cloudName, apiKey, apiSecret };
  return null;
}

/** Names of the Cloudinary variables that are set but incomplete (for diagnostics). */
export function missingCloudinaryVars(): string[] {
  const names = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const;
  const present = names.filter((n) => !!process.env[n]?.trim());
  return present.length > 0 && present.length < names.length ? names.filter((n) => !process.env[n]?.trim()) : [];
}

function assertLocalStorageUsable() {
  if (isServerless()) {
    const missing = missingCloudinaryVars();
    throw appError("FILE_STORAGE_UNSUPPORTED", {
      message: missing.length
        ? `Files cannot be stored on this serverless deployment because local storage is not shared between requests, and the Cloudinary configuration is incomplete (missing: ${missing.join(", ")}).`
        : "Files cannot be stored on this serverless deployment because local storage is not shared between requests and no Cloudinary credentials are configured.",
      action: "Configure CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET in the deployment environment (Production, Preview and Development), or run the worker and web server on a host with a shared TALEORA_STORAGE_DIR.",
      meta: { runtime: "serverless", vercelEnv: process.env.VERCEL_ENV ?? null, envMissing: missing.length ? missing : ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] },
    });
  }
}

function safeSegment(segment: string): string {
  const cleaned = segment.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 120) || "file";
}

/** Absolute path of a local object. Rejects any key that would escape the storage root. */
export function localObjectPath(kind: StorageKind, key: string): string {
  const root = path.join(storageRoot(), KIND_DIR[kind]);
  const resolved = path.resolve(root, key);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw appError("FILE_PATH_INVALID", {
      message: "The stored file path is not valid, so the file was not accessed.",
      meta: { kind, key: key.slice(0, 120) },
    });
  }
  return resolved;
}

export async function readLocalObject(kind: StorageKind, key: string): Promise<Buffer> {
  const abs = localObjectPath(kind, key);
  try {
    return await fs.readFile(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw appError("FILE_NOT_FOUND", {
        message: "The file is no longer available on the server.",
        action: "Generate the file again.",
        meta: { kind, key: key.slice(0, 120) },
      });
    }
    throw appError("FILE_STORAGE_FAILED", {
      message: "The file could not be read from server storage.",
      meta: { kind, key: key.slice(0, 120), fsCode: code ?? null, internalMessage: err instanceof Error ? err.message : String(err) },
      cause: err,
    });
  }
}

async function uploadToCloudinary(input: { kind: StorageKind; publicId: string; buffer: Buffer; mimeType: string; fileName: string }): Promise<StoredObject> {
  const cfg = cloudinaryConfig()!;
  const resourceType = input.kind === "export" ? "raw" : "image";
  const folder = `taleora/${KIND_DIR[input.kind]}`;
  const timestamp = Math.floor(Date.now() / 1000);
  // Cloudinary signature: sorted params (excluding file/api_key/resource_type/cloud_name) + secret.
  const toSign = `folder=${folder}&public_id=${input.publicId}&timestamp=${timestamp}`;
  const signature = crypto.createHash("sha1").update(toSign + cfg.apiSecret).digest("hex");

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(input.buffer)], { type: input.mimeType }), input.fileName);
  form.append("api_key", cfg.apiKey);
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("public_id", input.publicId);
  form.append("signature", signature);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let res: Response;
  try {
    res = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/${resourceType}/upload`, { method: "POST", body: form, signal: controller.signal });
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    throw appError(aborted ? "FILE_STORAGE_UNAVAILABLE" : "FILE_STORAGE_UNAVAILABLE", {
      message: aborted
        ? "The file storage provider did not respond within 30 seconds, so the file was not stored."
        : "The file storage provider could not be reached, so the file was not stored.",
      action: "Try again in a moment. If the problem persists, check network access to the storage provider.",
      retryable: true,
      meta: { storageProvider: "cloudinary", internalMessage: err instanceof Error ? err.message : String(err) },
      cause: err,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const meta = { storageProvider: "cloudinary", providerStatus: res.status, providerBody: body.slice(0, 500) };
    if (res.status === 401 || res.status === 403) {
      log.error("cloudinary rejected credentials", meta);
      throw appError("FILE_STORAGE_AUTH_FAILED", {
        message: "The file storage provider rejected the configured Cloudinary credentials, so the file was not stored.",
        action: "Verify CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET in the deployment environment and restart the application.",
        meta,
      });
    }
    if (res.status === 420 || res.status === 429) {
      throw appError("FILE_STORAGE_UNAVAILABLE", {
        message: "The file storage provider is rate-limiting uploads, so the file was not stored.",
        action: "Wait a minute and try again.",
        retryable: true,
        meta,
      });
    }
    if (res.status >= 500) {
      throw appError("FILE_STORAGE_UNAVAILABLE", {
        message: `The file storage provider returned an error (HTTP ${res.status}), so the file was not stored.`,
        action: "Wait a moment and try again.",
        retryable: true,
        meta,
      });
    }
    throw appError("FILE_STORAGE_FAILED", {
      message: `The file storage provider rejected the upload (HTTP ${res.status}), so the file was not stored.`,
      action: "Check the file type and size, then try again. If the problem persists, check the storage configuration.",
      meta,
    });
  }

  let data: any;
  try {
    data = await res.json();
  } catch (err) {
    throw appError("FILE_STORAGE_FAILED", {
      message: "The file storage provider returned a response that could not be read, so it is unknown whether the file was stored.",
      action: "Try again. If the problem persists, check the storage provider's status.",
      meta: { storageProvider: "cloudinary", internalMessage: err instanceof Error ? err.message : String(err) },
      cause: err,
    });
  }
  if (typeof data?.secure_url !== "string") {
    throw appError("FILE_STORAGE_FAILED", {
      message: "The file storage provider did not return a URL for the uploaded file, so the file cannot be served.",
      meta: { storageProvider: "cloudinary", responseKeys: Object.keys(data ?? {}).slice(0, 20) },
    });
  }
  return { provider: "cloudinary", url: data.secure_url, key: String(data.public_id ?? input.publicId), sizeBytes: Number(data.bytes ?? input.buffer.length), mimeType: input.mimeType };
}

/**
 * Store a generated file and return the URL to serve it from.
 * Local objects are served through `/api/v1/files/<kind>/<key>` so they work in every
 * runtime (Next.js does not serve files added to `public/` after build time).
 */
export async function storeObject(input: { kind: StorageKind; ownerId: string; fileName: string; mimeType: string; buffer: Buffer }): Promise<StoredObject> {
  if (input.buffer.length === 0) {
    throw appError("FILE_EMPTY", {
      message: "The generated file is empty, so it was not stored.",
      meta: { kind: input.kind, fileName: input.fileName },
    });
  }
  const ext = path.extname(input.fileName).replace(/[^A-Za-z0-9.]/g, "").slice(0, 10) || "";
  const base = safeSegment(path.basename(input.fileName, ext));
  const unique = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const key = `${safeSegment(input.ownerId)}/${base}-${unique}${ext}`;

  if (cloudinaryConfig()) {
    return uploadToCloudinary({ kind: input.kind, publicId: key.replace(/\//g, "_").replace(/\.[A-Za-z0-9.]+$/, ""), buffer: input.buffer, mimeType: input.mimeType, fileName: input.fileName });
  }

  assertLocalStorageUsable();
  const abs = localObjectPath(input.kind, key);
  try {
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, input.buffer);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw appError("FILE_STORAGE_FAILED", {
      message: "The file could not be written to server storage.",
      action: "Try again. If the problem persists, check that TALEORA_STORAGE_DIR is writable and has free space.",
      meta: { kind: input.kind, fsCode: code ?? null, internalMessage: err instanceof Error ? err.message : String(err) },
      cause: err,
    });
  }
  return { provider: "local", url: `/api/v1/files/${input.kind}/${key}`, key, sizeBytes: input.buffer.length, mimeType: input.mimeType };
}

/** Parse a `/api/v1/files/<kind>/<key>` URL back into its parts. */
export function parseStorageUrl(url: string): { kind: StorageKind; key: string } | null {
  const m = /^\/api\/v1\/files\/(avatar|cover|export)\/(.+)$/.exec(url);
  if (!m) return null;
  return { kind: m[1] as StorageKind, key: decodeURIComponent(m[2]) };
}
