/**
 * /api/ps2/signal — Pixel Streaming 2 signalling status/handshake stub.
 * Unconfigured (the current reality): reports dry_run, never fakes a
 * stream. Configured: returns the signal URL for the player to connect
 * to directly (real signalling is the PS2 server's job, not this API's).
 */
import { getPs2Status } from "../../../../ps2/ps2";
import { readyAppContext } from "../../../../server/appContext";

export async function GET(): Promise<Response> {
  const ctx = await readyAppContext();
  const status = getPs2Status(ctx.env);
  return Response.json({
    configured: status.configured,
    mode: status.mode,
    signalUrl: status.signalUrl ?? null,
    turnConfigured: status.turnConfigured,
    note: status.note,
  });
}

export async function POST(): Promise<Response> {
  const ctx = await readyAppContext();
  const status = getPs2Status(ctx.env);
  if (!status.configured) {
    return Response.json(
      { error: "ps2_not_configured", mode: "dry_run", note: status.note },
      { status: 501 });
  }
  return Response.json({ signalUrl: status.signalUrl, mode: status.mode });
}
