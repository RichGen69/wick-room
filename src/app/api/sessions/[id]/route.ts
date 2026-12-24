import { requireAuth } from "../../../../auth/auth";
import {
  errorResponse, readyAppContext,
} from "../../../../server/appContext";
import { sessionView } from "../../../../server/sessionView";

type Ctx = { params: Promise<{ id: string }> | { id: string } };

async function owned(request: Request, params: Ctx["params"]) {
  const ctx = await readyAppContext();
  const guard = requireAuth(request, ctx.authSecret.secret);
  if ("response" in guard) return { response: guard.response };
  const id = (await params).id;
  const ownership = ctx.ownership.get(id);
  // 404 (not 403) for other users' sessions — existence is not leaked.
  if (ownership === undefined || ownership.userId !== guard.claims.sub) {
    return {
      response: Response.json({ error: "not_found" }, { status: 404 }),
    };
  }
  return { ctx, ownership, id };
}

export async function GET(request: Request, { params }: Ctx): Promise<Response> {
  const found = await owned(request, params);
  if ("response" in found) return found.response;
  const handle = found.ctx.orchestrator.session(found.id);
  if (handle === undefined) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  return Response.json(
    { session: sessionView(handle, found.ownership, found.ctx.env) });
}

export async function DELETE(request: Request, { params }: Ctx): Promise<Response> {
  const found = await owned(request, params);
  if ("response" in found) return found.response;
  try {
    if (found.ctx.orchestrator.session(found.id) !== undefined) {
      await found.ctx.orchestrator.endSession(found.id);
    }
    // Ownership is cleaned even if the orchestrator already lost the
    // session — otherwise the record is stuck and undeletable forever.
    found.ctx.ownership.delete(found.id);
    return Response.json({ ok: true, dryRun: found.ctx.orchestrator.dryRun });
  } catch (error) {
    return errorResponse(error);
  }
}
