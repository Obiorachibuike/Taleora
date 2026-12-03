import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { storeObject, readLocalObject, localObjectPath, parseStorageUrl, missingCloudinaryVars, storageRoot } from "@/lib/storage";
import { isAppError } from "@/lib/errors";

const ENV_KEYS = ["TALEORA_STORAGE_DIR", "VERCEL", "AWS_LAMBDA_FUNCTION_NAME", "CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const;
const saved: Record<string, string | undefined> = {};
let tmpDir = "";

beforeEach(async () => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "taleora-storage-"));
  process.env.TALEORA_STORAGE_DIR = tmpDir;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    expect(isAppError(err)).toBe(true);
    return (err as any).code as string;
  }
  throw new Error("expected the call to reject");
}

describe("local object storage", () => {
  it("stores a file under the storage root and reads it back", async () => {
    const buffer = Buffer.from("Elias crossed the mountain pass.", "utf8");
    const stored = await storeObject({ kind: "export", ownerId: "user-1", fileName: "My Book!.txt", mimeType: "text/plain", buffer });

    expect(stored.provider).toBe("local");
    expect(stored.sizeBytes).toBe(buffer.length);
    expect(stored.mimeType).toBe("text/plain");
    expect(stored.url).toMatch(/^\/api\/v1\/files\/export\/user-1\/My-Book-\w+-\w+\.txt$/);

    const parsed = parseStorageUrl(stored.url);
    expect(parsed).toEqual({ kind: "export", key: stored.key });
    expect((await readLocalObject("export", stored.key)).equals(buffer)).toBe(true);

    const abs = localObjectPath("export", stored.key);
    expect(abs.startsWith(path.join(storageRoot(), "exports") + path.sep)).toBe(true);
  });

  it("gives every stored object a unique key", async () => {
    const input = { kind: "avatar" as const, ownerId: "user-2", fileName: "avatar.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
    const a = await storeObject(input);
    const b = await storeObject(input);
    expect(a.key).not.toBe(b.key);
    expect(a.url).not.toBe(b.url);
  });

  it("refuses an empty file", async () => {
    expect(await codeOf(storeObject({ kind: "export", ownerId: "u", fileName: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) }))).toBe("FILE_EMPTY");
  });

  it("refuses keys that would escape the storage root", async () => {
    for (const key of ["../../etc/passwd", "user/../../../etc/passwd", "/etc/passwd"]) {
      expect(await codeOf(Promise.resolve().then(() => localObjectPath("export", key))), key).toBe("FILE_PATH_INVALID");
    }
  });

  it("reports a missing object as FILE_NOT_FOUND", async () => {
    expect(await codeOf(readLocalObject("cover", "user-3/does-not-exist.png"))).toBe("FILE_NOT_FOUND");
  });

  it("refuses local storage on serverless runtimes", async () => {
    process.env.VERCEL = "1";
    process.env.CLOUDINARY_CLOUD_NAME = "taleora";
    const err = await storeObject({ kind: "export", ownerId: "u", fileName: "a.txt", mimeType: "text/plain", buffer: Buffer.from("x") }).catch((e) => e);
    expect(err.code).toBe("FILE_STORAGE_UNSUPPORTED");
    expect(err.status).toBe(503);
    expect(err.message).toContain("CLOUDINARY_API_KEY");
    expect(err.message).toContain("CLOUDINARY_API_SECRET");
    expect(err.meta.envMissing).toEqual(["CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]);

    process.env.AWS_LAMBDA_FUNCTION_NAME = "taleora-worker";
    delete process.env.VERCEL;
    expect(await codeOf(storeObject({ kind: "export", ownerId: "u", fileName: "a.txt", mimeType: "text/plain", buffer: Buffer.from("x") }))).toBe("FILE_STORAGE_UNSUPPORTED");
  });

  it("names the Cloudinary variables that are missing", () => {
    expect(missingCloudinaryVars()).toEqual([]);
    process.env.CLOUDINARY_CLOUD_NAME = "taleora";
    process.env.CLOUDINARY_API_KEY = "key";
    expect(missingCloudinaryVars()).toEqual(["CLOUDINARY_API_SECRET"]);
  });

  it("only parses its own URL scheme", () => {
    expect(parseStorageUrl("/api/v1/files/avatar/user/a.png")).toEqual({ kind: "avatar", key: "user/a.png" });
    expect(parseStorageUrl("/api/v1/files/secret/user/a.png")).toBeNull();
    expect(parseStorageUrl("https://example.com/a.png")).toBeNull();
    expect(parseStorageUrl("/public/exports/a.txt")).toBeNull();
  });
});

describe("cloudinary object storage", () => {
  function configureCloudinary() {
    process.env.CLOUDINARY_CLOUD_NAME = "taleora";
    process.env.CLOUDINARY_API_KEY = "api-key";
    process.env.CLOUDINARY_API_SECRET = "api-secret";
  }

  it("uploads with a signed request and returns the secure URL", async () => {
    configureCloudinary();
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toBe("https://api.cloudinary.com/v1_1/taleora/raw/upload");
      const form = init.body as FormData;
      expect(form.get("api_key")).toBe("api-key");
      expect(typeof form.get("signature")).toBe("string");
      expect((form.get("signature") as string).length).toBe(40);
      // The secret is never sent, only the signature derived from it.
      expect(JSON.stringify([...form.entries()])).not.toContain("api-secret");
      return new Response(JSON.stringify({ secure_url: "https://res.cloudinary.com/taleora/raw/upload/abc.txt", public_id: "abc", bytes: 12 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const stored = await storeObject({ kind: "export", ownerId: "user-1", fileName: "book.txt", mimeType: "text/plain", buffer: Buffer.from("hello world!") });
    expect(stored).toEqual({
      provider: "cloudinary",
      url: "https://res.cloudinary.com/taleora/raw/upload/abc.txt",
      key: "abc",
      sizeBytes: 12,
      mimeType: "text/plain",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("classifies rejected credentials, rate limits and outages", async () => {
    configureCloudinary();
    const input = { kind: "export" as const, ownerId: "u", fileName: "a.txt", mimeType: "text/plain", buffer: Buffer.from("x") };

    vi.stubGlobal("fetch", async () => new Response("bad key", { status: 401 }));
    const auth = await storeObject(input).catch((e) => e);
    expect(auth.code).toBe("FILE_STORAGE_AUTH_FAILED");
    expect(auth.retryable).toBe(false);
    expect(JSON.stringify(auth.toClient())).not.toContain("api-secret");

    vi.stubGlobal("fetch", async () => new Response("slow down", { status: 429 }));
    const limited = await storeObject(input).catch((e) => e);
    expect(limited.code).toBe("FILE_STORAGE_UNAVAILABLE");
    expect(limited.retryable).toBe(true);

    vi.stubGlobal("fetch", async () => new Response("boom", { status: 503 }));
    const outage = await storeObject(input).catch((e) => e);
    expect(outage.code).toBe("FILE_STORAGE_UNAVAILABLE");
    expect(outage.retryable).toBe(true);

    vi.stubGlobal("fetch", async () => { throw Object.assign(new Error("fetch failed"), { name: "TypeError" }); });
    expect(await codeOf(storeObject(input))).toBe("FILE_STORAGE_UNAVAILABLE");

    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "Invalid file" } }), { status: 400 }));
    const rejected = await storeObject(input).catch((e) => e);
    expect(rejected.code).toBe("FILE_STORAGE_FAILED");
    expect(rejected.retryable).toBe(false);
  });
});
