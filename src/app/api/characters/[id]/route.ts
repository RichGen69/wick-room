import { z } from "zod";
import { requireAuth } from "../../../../auth/auth";
import { characterInputSchema } from "../../../../characters/characters";
import {
  errorResponse, readJson, readyAppContext,
} from "../../../../server/appContext";

type Ctx = { params: Promise<{ id: string }> | { id: string } };
const patchSchema = characterInputSchema.omit({ id: true }).partial()
  .extend({}).refine((v) => Object.keys(v).length > 0, "empty patch");

export async function GET(_req: Request, { params }: Ctx): Promise<Response> {
  const ctx = await readyAppContext();
  try {
    return Response.json(
      { character: await ctx.characters.get((await params).id) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request, { params }: Ctx): Promise<Response> {
  const ctx = await readyAppContext();
  const guard = requireAuth(request, ctx.authSecret.secret);
  if ("response" in guard) return guard.response;
  const parsed = patchSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  try {
    return Response.json({
      character: await ctx.characters.update((await params).id, parsed.data, guard.claims.sub),
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Ctx): Promise<Response> {
  const ctx = await readyAppContext();
  const guard = requireAuth(request, ctx.authSecret.secret);
  if ("response" in guard) return guard.response;
  try {
    await ctx.characters.remove((await params).id, guard.claims.sub);
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
