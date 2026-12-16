/** GET /api/healthz — liveness. Dry-run is a healthy state here. */
import { readyAppContext } from "../../../server/appContext";
import { getPs2Status } from "../../../ps2/ps2";

export async function GET(): Promise<Response> {
  const ctx = await readyAppContext();
  return Response.json({
    ok: true,
    dryRun: ctx.orchestrator.dryRun,
    authMode: ctx.authSecret.source,
    ps2: getPs2Status(ctx.env).mode,
  });
}
