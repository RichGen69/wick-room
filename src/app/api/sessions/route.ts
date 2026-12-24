/**
 * /api/sessions — auth-gated. Create wires straight into the existing
 * SessionOrchestrator (dry-run provider by default; quadruple = 4 slots).
 * Users only ever see their own sessions.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAuth } from "../../../auth/auth";
import { SESSION_MODES, type SessionMode } from "../../../orchestration/sessionModes";
import {
  errorResponse, readJson, readyAppContext,
} from "../../../server/appContext";
import { sessionView } from "../../../server/sessionView";

export const MAX_SESSIONS_PER_USER = 8;

const createSchema = z.object({
  characterId: z.string().min(1).max(64).optional(),
  mode: z.enum(SESSION_MODES as unknown as [SessionMode, ...SessionMode[]])
    .optional(),
  streams: z.number().int().min(1).max(16).optional(),
  gpusPerStream: z.number().int().min(1).max(8).optional(),
});

export async function GET(request: Request): Promise<Response> {
  const ctx = await readyAppContext();
  const guard = requireAuth(request, ctx.authSecret.secret);
  if ("response" in guard) return guard.response;
  const mine = [...ctx.ownership.values()]
    .filter((o) => o.userId === guard.claims.sub)
    .flatMap((o) => {
      const handle = ctx.orchestrator.session(o.sessionId);
      if (handle === undefined) {
        ctx.ownership.delete(o.sessionId); // self-heal stale ownership
        return [];
      }
      return [sessionView(handle, o, ctx.env)];
    });
  return Response.json({ sessions: mine, dryRun: ctx.orchestrator.dryRun });
}

export async function POST(request: Request): Promise<Response> {
  const ctx = await readyAppContext();
  const guard = requireAuth(request, ctx.authSecret.secret);
  if ("response" in guard) return guard.response;
  const parsed = createSchema.safeParse(await readJson(request) ?? {});
  if (!parsed.success) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  // Per-user active-session cap: one account must not allocate the fleet.
  const activeMine = [...ctx.ownership.values()]
    .filter((o) => o.userId === guard.claims.sub &&
      ctx.orchestrator.session(o.sessionId) !== undefined).length;
  if (activeMine >= MAX_SESSIONS_PER_USER) {
    return Response.json(
      { error: "too_many_sessions", message: `max ${MAX_SESSIONS_PER_USER} active sessions per user` },
      { status: 429 });
  }
  try {
    let mode: SessionMode = parsed.data.mode ?? "single";
    if (parsed.data.characterId !== undefined) {
      const character = await ctx.characters.get(parsed.data.characterId);
      if (parsed.data.mode === undefined) mode = character.defaultMode;
    }
    const sessionId = randomUUID();
    const handle = await ctx.orchestrator.requestSession({
      sessionId,
      mode,
      ...(parsed.data.streams !== undefined
        ? { streams: parsed.data.streams } : {}),
      ...(parsed.data.gpusPerStream !== undefined
        ? { gpusPerStream: parsed.data.gpusPerStream } : {}),
    });
    const ownership = {
      sessionId,
      userId: guard.claims.sub,
      characterId: parsed.data.characterId,
      createdAt: new Date().toISOString(),
    };
    ctx.ownership.set(sessionId, ownership);
    return Response.json(
      { session: sessionView(handle, ownership, ctx.env) }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
