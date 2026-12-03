import { withAuth, apiOk, parseBody, appError } from "@/lib/api/handler";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { eq } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const profileSchema = z.object({
  name: z.string().trim().min(1, "Name cannot be empty.").max(120).optional(),
  bio: z.string().max(2000).optional(),
  website: z.string().max(300).optional(),
  locale: z.string().max(10).optional(),
  timezone: z.string().max(60).optional(),
  // null or "" clears the avatar
  avatarUrl: z.string().max(500).nullable().optional(),
});

export const PATCH = withAuth(async (req, ctx) => {
  const body = await parseBody(req, profileSchema);
  const db = await getDb();
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.name !== undefined) updates.name = body.name;
  if (body.bio !== undefined) updates.bio = body.bio;
  if (body.locale !== undefined) updates.locale = body.locale;
  if (body.timezone !== undefined) updates.timezone = body.timezone;
  if (body.website !== undefined) {
    const site = body.website.trim();
    if (site && !/^https?:\/\//i.test(site)) {
      throw appError("VALIDATION_FAILED", {
        message: "The website must be a full URL that starts with http:// or https://.",
        details: { fields: [{ field: "website", message: "website must start with http:// or https://." }] },
      });
    }
    updates.website = site || null;
  }
  if (body.avatarUrl !== undefined) {
    if (body.avatarUrl === null || body.avatarUrl === "") {
      updates.avatarUrl = null;
    } else {
      // Allow https URLs and our own storage paths only — never raw data URLs from this endpoint.
      const u = body.avatarUrl.trim();
      if (!/^https:\/\//i.test(u) && !/^\/api\/v1\/files\/avatar\//.test(u) && !/^\/avatars\//.test(u)) {
        throw appError("AVATAR_INVALID", {
          message: "The avatar URL must be an https:// URL or an avatar uploaded through Taleora.",
          action: "Upload an image file, or enter an https:// image URL.",
          details: { fields: [{ field: "avatarUrl", message: "avatarUrl must be an https:// URL or a Taleora avatar path." }] },
        });
      }
      updates.avatarUrl = u;
    }
  }
  if (Object.keys(updates).length === 1) {
    throw appError("MISSING_REQUIRED_FIELD", {
      message: "No profile fields were provided, so nothing was changed.",
      action: "Change at least one field and save again.",
    });
  }
  const [updated] = await db.update(users).set(updates).where(eq(users.id, ctx.user!.id)).returning();
  if (!updated) throw appError("USER_NOT_FOUND", { meta: { userId: ctx.user!.id } });
  return apiOk({ user: sanitize(updated) }, ctx.requestId);
}, { operation: "updating your profile" });

export const GET = withAuth(async (req, ctx) => {
  return apiOk({ user: sanitize(ctx.user!) }, ctx.requestId);
}, { operation: "reading your profile" });

function sanitize(u: any) {
  return { id: u.id, email: u.email, name: u.name, role: u.role, avatarUrl: u.avatarUrl, bio: u.bio, website: u.website, locale: u.locale, timezone: u.timezone, emailVerifiedAt: u.emailVerifiedAt };
}
