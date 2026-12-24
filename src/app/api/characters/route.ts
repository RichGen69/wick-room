/**
 * /api/characters — Character Studio v0.5 backend.
 * GET is open (roster is public); mutations require a JWT.
 */
import { requireAuth } from "../../../auth/auth";
import { characterInputSchema } from "../../../characters/characters";
import {
  errorResponse, readJson, readyAppContext,
} from "../../../server/appContext";

export async function GET(): Promise<Response> {
  const ctx = await readyAppContext();
  return Response.json({
    characters: await ctx.characters.list(),
    dryRun: ctx.orchestrator.dryRun,
  });
}

export async function POST(request: Request): Promise<Response> {
  const ctx = await readyAppContext();
  const guard = requireAuth(request, ctx.authSecret.secret);
  if ("response" in guard) return guard.response;
  const parsed = characterInputSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return Response.json(
      { error: "invalid_body", issues: parsed.error.issues.map((i) => i.path.join(".")) },
      { status: 400 });
  }
  try {
    return Response.json(
      { character: await ctx.characters.create(parsed.data, guard.claims.sub) },
      { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
