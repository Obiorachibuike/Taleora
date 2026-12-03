import { withAuth, appError, uuidParam, queryInt } from "@/lib/api/handler";
import { getJob, getJobEvents } from "@/lib/jobs/service";
import { toAppError } from "@/lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TERMINAL = ["COMPLETED", "FAILED", "CANCELLED"];
const POLL_MS = 1000;
const MAX_POLLS = 240; // ≈ 4 minutes before the client is expected to reconnect

/** SSE: replays events from last known seq, then streams new ones until the job ends. */
export const GET = withAuth(async (req, ctx) => {
  const jobId = uuidParam(ctx.params.id, "job id");
  const job = await getJob(jobId, ctx.user!.id);
  if (!job) throw appError("JOB_NOT_FOUND", { details: { jobId } });

  const lastEventId = queryInt(new URL(req.url), "lastEventId", 0, { min: 0 });
  const encoder = new TextEncoder();
  const userId = ctx.user!.id;

  const stream = new ReadableStream({
    async start(controller) {
      let lastSeq = lastEventId;
      /** The most recent `failed` event, forwarded with the `done` event. */
      let lastFailure: Record<string, unknown> | null = null;
      const send = (chunk: string) => {
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          // The client disconnected; nothing else to do.
        }
      };
      const forward = (events: Array<{ seq: number; eventType: string; data: Record<string, unknown> }>) => {
        for (const ev of events) {
          lastSeq = Math.max(lastSeq, ev.seq);
          if (ev.eventType === "failed") lastFailure = ev.data ?? null;
          send(`id: ${ev.seq}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev.data)}\n\n`);
        }
      };

      try {
        // A comment frame flushes headers immediately so the client knows the stream is open.
        send(`: connected to job ${jobId}\n\n`);

        const replay = await getJobEvents(jobId, lastEventId);
        forward(replay.slice(0, 200));

        for (let attempt = 0; attempt < MAX_POLLS; attempt++) {
          const freshJob = await getJob(jobId, userId);
          if (!freshJob) {
            send(`event: done\ndata: ${JSON.stringify({ status: "UNKNOWN" })}\n\n`);
            break;
          }
          const fresh = await getJobEvents(jobId, lastSeq);
          forward(fresh);
          if (TERMINAL.includes(freshJob.status)) {
            send(`event: done\ndata: ${JSON.stringify({
              status: freshJob.status,
              error: freshJob.status === "FAILED" ? lastFailure : null,
            })}\n\n`);
            break;
          }
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
      } catch (err) {
        // A database failure mid-stream must not leave the client waiting forever: report a
        // precise, client-safe error and close.
        const appErr = toAppError(err, { operation: "streaming generation progress" });
        send(`event: error\ndata: ${JSON.stringify({ code: appErr.code, message: appErr.message, referenceId: appErr.referenceId, retryable: true })}\n\n`);
      } finally {
        try { controller.close(); } catch { /* already closed */ }
      }
    },
    cancel() { /* the client went away */ },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Request-Id": ctx.requestId,
    },
  });
}, { operation: "streaming generation progress" });
