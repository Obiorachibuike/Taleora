import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/lib/db";
import { publicStories, stories, chapters, projects, users } from "@/lib/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { Button } from "@/components/ui";
import type { Metadata } from "next";

/** `public` is listed, `unlisted` is reachable by direct link only. Anything else is not served. */
const SERVED_VISIBILITIES = new Set(["public", "unlisted"]);

export const dynamic = "force-dynamic";

const MAX_CHAPTERS = 20;
const EXCERPT_CHARS = 600;

async function loadPublicStory(slug: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(slug)) return null;
  const db = await getDb();
  const pub = (await db.select().from(publicStories).where(eq(publicStories.slug, slug)).limit(1))[0];
  if (!pub || !SERVED_VISIBILITIES.has(pub.visibility)) return null;
  const story = (await db.select().from(stories).where(and(eq(stories.id, pub.storyId), isNull(stories.deletedAt))).limit(1))[0];
  if (!story) return null;
  const project = (await db.select({ id: projects.id, deletedAt: projects.deletedAt }).from(projects).where(eq(projects.id, story.projectId)).limit(1))[0];
  if (!project || project.deletedAt) return null;
  const author = (await db.select({ id: users.id }).from(users).where(and(eq(users.id, story.userId), isNull(users.deletedAt))).limit(1))[0];
  if (!author) return null;
  const rows = await db.select({ index: chapters.index, title: chapters.title, content: chapters.content }).from(chapters)
    .where(and(eq(chapters.projectId, story.projectId), isNull(chapters.deletedAt)))
    .orderBy(chapters.index)
    .limit(MAX_CHAPTERS);
  return { pub, story, chapters: rows };
}

export async function generateMetadata({ params }: { params: { slug: string } }): Promise<Metadata> {
  const data = await loadPublicStory(params.slug);
  if (!data) return { title: "Story not found", robots: { index: false, follow: false } };
  // Unlisted stories must not be indexed: the link itself is the access token.
  const indexable = data.pub.visibility === "public";
  return {
    title: data.pub.title,
    description: data.pub.description ?? undefined,
    robots: { index: indexable, follow: indexable },
    openGraph: { title: data.pub.title, description: data.pub.description ?? undefined, type: "article" },
  };
}

/** Public reading page for a published story. Shows an excerpt per chapter only. */
export default async function PublicStoryPage({ params }: { params: { slug: string } }) {
  const data = await loadPublicStory(params.slug);
  if (!data) notFound();
  const { pub, story, chapters: rows } = data;

  return (
    <main className="mx-auto max-w-3xl px-6 py-16">
      <header className="border-b border-line pb-8">
        <p className="text-xs uppercase tracking-[0.3em] text-accent">Published on Taleora</p>
        <h1 className="mt-3 font-display text-4xl font-bold">{pub.title}</h1>
        {pub.description && <p className="mt-3 text-muted">{pub.description}</p>}
        <p className="mt-4 text-xs text-muted">
          {story.wordCount.toLocaleString()} words · {rows.length} chapter{rows.length === 1 ? "" : "s"}
          {pub.publishedAt ? ` · ${new Date(pub.publishedAt).toLocaleDateString()}` : ""}
        </p>
      </header>

      {pub.coverUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={pub.coverUrl} alt={`Cover of ${pub.title}`} className="mt-8 w-full rounded-2xl border border-line object-cover" />
      )}

      {rows.length === 0 ? (
        <p className="mt-10 text-sm text-muted">The author has not published any chapters yet.</p>
      ) : (
        <div className="mt-10 space-y-10">
          {rows.map((c: { index: number; title: string; content: string | null }) => {
            const text = c.content ?? "";
            const excerpt = text.slice(0, EXCERPT_CHARS);
            return (
              <article key={c.index}>
                <h2 className="font-display text-2xl font-semibold">
                  <span className="mr-2 font-mono text-sm text-muted">{c.index + 1}.</span>
                  {c.title}
                </h2>
                {excerpt ? (
                  <p className="mt-3 whitespace-pre-wrap text-lg leading-relaxed text-ink/90">{excerpt}</p>
                ) : (
                  <p className="mt-3 text-sm text-muted">This chapter has no content yet.</p>
                )}
                {text.length > EXCERPT_CHARS && (
                  <p className="mt-3 text-sm italic text-muted">… the rest of this chapter is available to readers on Taleora.</p>
                )}
              </article>
            );
          })}
        </div>
      )}

      <footer className="mt-16 border-t border-line pt-8 text-center">
        <p className="text-sm text-muted">Want to write and publish your own story?</p>
        <Link href="/register" className="mt-4 inline-block">
          <Button variant="accent">Start writing on Taleora</Button>
        </Link>
      </footer>
    </main>
  );
}
