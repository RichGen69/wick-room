import { credentialsSchema } from "../../../../auth/auth";
import {
  errorResponse, readJson, readyAppContext,
} from "../../../../server/appContext";

export async function POST(request: Request): Promise<Response> {
  const parsed = credentialsSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return Response.json(
      { error: "invalid_body", message: "email + password (min 8) required" },
      { status: 400 });
  }
  try {
    const ctx = await readyAppContext();
    const result = await ctx.auth.register(
      parsed.data.email, parsed.data.password);
    return Response.json(result, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
