/**
 * GPU session routing — Richard's routing decision (2026-12-14):
 *
 *   Quadruple = four independently managed simultaneous streams.
 *
 * Precisely: a quadruple session is FOUR logical session slots, each its
 * own independently scheduled rendering session with its own Pixel
 * Streaming 2 connection, one GPU per slot by default. (This fixes the
 * spec bug where the `quadruple` route requested only two GPUs.)
 *
 * Modes:
 *   single           1 slot,  1 stream,  1 GPU/stream
 *   dual             2 slots, 2 streams, 1 GPU/stream  (2 GPUs total)
 *   quadruple        4 slots, 4 streams, 1 GPU/stream  (4 GPUs total)
 *   high_performance N slots, N streams, >=2 GPUs/stream (multi-GPU)
 *
 * GPU allocation is based on actual worker capacity: slots are placed on
 * workers with enough free GPUs; whatever does not fit becomes overflow
 * that autoscaling provisioning must cover. One dedicated baseline worker
 * is always part of the fleet; capacity beyond it is autoscaled.
 */

export type SessionMode =
  | "single"
  | "dual"
  | "quadruple"
  | "high_performance";

export const SESSION_MODES: readonly SessionMode[] = [
  "single",
  "dual",
  "quadruple",
  "high_performance",
];

export function isSessionMode(value: unknown): value is SessionMode {
  return (
    value === "single" ||
    value === "dual" ||
    value === "quadruple" ||
    value === "high_performance"
  );
}

/** Total GPUs a mode needs — quadruple is 4 slots x 1 GPU, never 2. */
export function gpusNeeded(
  mode: SessionMode,
  options?: { streams?: number; gpusPerStream?: number },
): number {
  return planSession(mode, options).totalGpus;
}

export interface SessionPlan {
  readonly mode: SessionMode;
  /** Independently managed logical session slots. */
  readonly streamSlots: number;
  readonly gpusPerStream: number;
  readonly totalGpus: number;
  /** One Pixel Streaming 2 connection per slot. */
  readonly pixelStreamingConnections: number;
}

export class SessionPlanError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SessionPlanError";
  }
}

export const MAX_STREAMS = 64;
export const MAX_GPUS_PER_STREAM = 16;

export function planSession(
  mode: SessionMode,
  options?: { streams?: number; gpusPerStream?: number },
): SessionPlan {
  switch (mode) {
    case "single": {
      const gpusPerStream = options?.gpusPerStream ?? 1;
      if (gpusPerStream !== 1) {
        throw new SessionPlanError(
          "single mode is exactly 1 GPU/stream; use high_performance for multi-GPU",
        );
      }
      return {
        mode,
        streamSlots: 1,
        gpusPerStream: 1,
        totalGpus: 1,
        pixelStreamingConnections: 1,
      };
    }
    case "dual": {
      const gpusPerStream = options?.gpusPerStream ?? 1;
      if (gpusPerStream !== 1) {
        throw new SessionPlanError(
          "dual mode is exactly 1 GPU/stream; use high_performance for multi-GPU",
        );
      }
      return {
        mode,
        streamSlots: 2,
        gpusPerStream: 1,
        totalGpus: 2,
        pixelStreamingConnections: 2,
      };
    }
    case "quadruple": {
      const gpusPerStream = options?.gpusPerStream ?? 1;
      if (gpusPerStream < 1 || gpusPerStream > MAX_GPUS_PER_STREAM ||
          !Number.isInteger(gpusPerStream)) {
        throw new SessionPlanError(
          `gpusPerStream must be an integer in 1..${MAX_GPUS_PER_STREAM}`);
      }
      // Four independently managed streams — never two.
      const streamSlots = 4;
      return {
        mode,
        streamSlots,
        gpusPerStream,
        totalGpus: streamSlots * gpusPerStream,
        pixelStreamingConnections: streamSlots,
      };
    }
    case "high_performance": {
      const streams = options?.streams ?? 1;
      const gpusPerStream = options?.gpusPerStream ?? 2;
      if (!Number.isInteger(streams) || streams < 1 || streams > MAX_STREAMS) {
        throw new SessionPlanError(
          `streams must be an integer in 1..${MAX_STREAMS}`);
      }
      if (!Number.isInteger(gpusPerStream) || gpusPerStream < 2 ||
          gpusPerStream > MAX_GPUS_PER_STREAM) {
        throw new SessionPlanError(
          `high_performance requires 2..${MAX_GPUS_PER_STREAM} GPUs/stream (multi-GPU mode)`,
        );
      }
      return {
        mode,
        streamSlots: streams,
        gpusPerStream,
        totalGpus: streams * gpusPerStream,
        pixelStreamingConnections: streams,
      };
    }
    default:
      throw new SessionPlanError(`unknown session mode: ${String(mode)}`);
  }
}

export interface WorkerCapacity {
  readonly workerId: string;
  readonly totalGpus: number;
  readonly usedGpus: number;
  /** Dedicated baseline workers are never autoscaled away. */
  readonly baseline: boolean;
}

export interface SlotAssignment {
  readonly slotIndex: number;
  readonly workerId: string;
  readonly gpus: number;
}

export interface AllocationResult {
  readonly assignments: readonly SlotAssignment[];
  /** Slots that fit nowhere in current capacity — autoscaling overflow. */
  readonly overflowSlots: readonly number[];
  readonly overflowGpus: number;
}

/**
 * Place each slot on a worker with enough free GPUs (a slot's GPUs must
 * live on one worker). Deterministic: baseline workers first, then by
 * workerId. Pure function — capacity in, placement out.
 */
export function allocateSlots(
  plan: SessionPlan,
  workers: readonly WorkerCapacity[],
): AllocationResult {
  const free = new Map<string, number>();
  // Duplicate workerIds would double-count one worker's capacity (the
  // free map keys by id, the ordered list does not). First entry wins.
  const seen = new Set<string>();
  const unique = workers.filter((w) => {
    if (seen.has(w.workerId)) return false;
    seen.add(w.workerId);
    return true;
  });
  const ordered = [...unique].sort((a, b) => {
    if (a.baseline !== b.baseline) {
      return a.baseline ? -1 : 1;
    }
    return a.workerId.localeCompare(b.workerId);
  });
  for (const worker of ordered) {
    const total = Number.isFinite(worker.totalGpus) ? Math.max(0, worker.totalGpus) : 0;
    const used = Number.isFinite(worker.usedGpus)
      ? Math.min(total, Math.max(0, worker.usedGpus)) : total;
    free.set(worker.workerId, total - used);
  }

  const assignments: SlotAssignment[] = [];
  const overflowSlots: number[] = [];
  for (let slot = 0; slot < plan.streamSlots; slot += 1) {
    const host = ordered.find(
      (worker) => (free.get(worker.workerId) ?? 0) >= plan.gpusPerStream,
    );
    if (host === undefined) {
      overflowSlots.push(slot);
    } else {
      free.set(host.workerId, (free.get(host.workerId) ?? 0) - plan.gpusPerStream);
      assignments.push({
        slotIndex: slot,
        workerId: host.workerId,
        gpus: plan.gpusPerStream,
      });
    }
  }

  return {
    assignments,
    overflowSlots,
    overflowGpus: overflowSlots.length * plan.gpusPerStream,
  };
}
