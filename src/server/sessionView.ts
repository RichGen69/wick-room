import type { SessionHandle } from "../orchestration/sessionOrchestrator";
import type { SessionOwnership } from "./appContext";
import { getPs2Status } from "../ps2/ps2";

export function sessionView(
  handle: SessionHandle,
  ownership: SessionOwnership,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, unknown> {
  const ps2 = getPs2Status(env);
  return {
    sessionId: handle.sessionId,
    characterId: ownership.characterId ?? null,
    mode: handle.plan.mode,
    streamSlots: handle.plan.streamSlots,
    gpusPerStream: handle.plan.gpusPerStream,
    totalGpus: handle.plan.totalGpus,
    pixelStreamingConnections: handle.plan.pixelStreamingConnections,
    slotWorkers: handle.slotWorkers,
    state: handle.lifecycle.state,
    dryRun: handle.dryRun,
    createdAt: ownership.createdAt,
    ps2: { mode: ps2.mode, configured: ps2.configured },
  };
}
