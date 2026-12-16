import { credentialsSchema } from "../../../../auth/auth";
import {
  errorResponse, readJson, readyAppContext,
} from "../../../../server/appContext";

export async function POST(request: Request): Promise<Response> {
  const parsed = credentialsSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  try {
    const ctx = await readyAppContext();
    return Response.json(
      await ctx.auth.login(parsed.data.email, parsed.data.password));
  } catch (error) {
    return errorResponse(error);
  }
}
