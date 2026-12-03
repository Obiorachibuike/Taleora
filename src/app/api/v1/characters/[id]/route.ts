import { withAuth, apiOk, parseBody, requireOwnership, appError, uuidParam } from "@/lib/api/handler";
import { characterCreateSchema } from "@/lib/validation/schemas";
import { getDb } from "@/lib/db";
import { characters } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function loadCharacter(id: string) {
  const db = await getDb();
  const rows = await db.select().from(characters).where(and(eq(characters.id, id), isNull(characters.deletedAt))).limit(1);
  const character = rows[0];
  if (!character) throw appError("CHARACTER_NOT_FOUND", { details: { characterId: id } });
  return { db, character };
}

export const GET = withAuth(async (req, ctx) => {
  const id = uuidParam(ctx.params.id, "character id");
  const { character } = await loadCharacter(id);
  requireOwnership(ctx.user!, character.userId);
  return apiOk({ character }, ctx.requestId);
}, { operation: "reading a character" });

export const PATCH = withAuth(async (req, ctx) => {
  const id = uuidParam(ctx.params.id, "character id");
  const { db, character: c } = await loadCharacter(id);
  requireOwnership(ctx.user!, c.userId);
  const body = await parseBody(req, characterCreateSchema);
  if (body.version !== undefined && body.version !== c.version) {
    throw appError("VERSION_CONFLICT", {
      message: `This character was changed elsewhere (you edited version ${body.version}, the latest is version ${c.version}), so your change was not saved.`,
      action: "Reload the character, re-apply your changes and save again.",
      details: { expected: body.version, current: c.version, characterId: c.id },
    });
  }
  const [updated] = await db.update(characters).set({
    name: body.name, age: body.age ?? c.age, type: body.type ?? c.type, role: body.role ?? c.role,
    appearance: body.appearance ?? c.appearance, personality: body.personality ?? c.personality,
    background: body.background ?? c.background, motivations: body.motivations ?? c.motivations,
    strengths: body.strengths ?? c.strengths, weaknesses: body.weaknesses ?? c.weaknesses,
    fears: body.fears ?? c.fears, goals: body.goals ?? c.goals,
    speechPatterns: body.speechPatterns ?? c.speechPatterns,
    developmentNotes: body.developmentNotes ?? c.developmentNotes,
    importantEvents: body.importantEvents ?? c.importantEvents,
    relationships: body.relationships ?? c.relationships,
    version: c.version + 1,
    updatedAt: new Date(),
  }).where(eq(characters.id, c.id)).returning();
  return apiOk({ character: updated }, ctx.requestId);
}, { operation: "updating a character" });

export const DELETE = withAuth(async (req, ctx) => {
  const id = uuidParam(ctx.params.id, "character id");
  const { db, character } = await loadCharacter(id);
  requireOwnership(ctx.user!, character.userId);
  await db.update(characters).set({ deletedAt: new Date() }).where(eq(characters.id, character.id));
  return apiOk({ deleted: true, characterId: character.id }, ctx.requestId);
}, { operation: "deleting a character" });
