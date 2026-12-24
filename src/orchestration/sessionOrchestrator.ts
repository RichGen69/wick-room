/**
 * Session orchestrator — ties the layer together:
 *
 *   request → plan (single / quadruple=4 streams / high_performance)
 *           → allocate slots on actual worker capacity (baseline first)
 *           → overflow slots become idempotent provisioning jobs
 *           → dry-run provider creates workers, registry tracks them
 *             before any session update (orphan-proof)
 *           → lifecycle provisioning → streaming, JARVIS-monitored
 *           → Prometheus metrics at every step (bounded labels only)
 *
 * Architecture intent: Angular → JARVIS API → Redis/BullMQ → RunPod GPU
 * workers → Pixel Streaming 2 → Angular. None of Angular, Redis, RunPod,
 * or a GPU exists in this repo yet; the queue and provider are dry-run
 * adapters behind interfaces, and live mode fails closed without
 * credentials + owner approval (see config.ts). Charter containment is
 * untouched: nothing here publishes, contacts outside, or spends — in
 * dry-run there is not even a network call to spend through.
 */

import {
  createWickMetrics,
  type WickMetrics,
} from "../observability/metrics";
import {
  assertLiveAllowed,
  type OrchestrationConfig,
} from "./config";
import {
  InMemoryProvisioningQueue,
  type ProvisioningQueue,
} from "./provisioningQueue";
import {
  SessionLifecycle,
  type JarvisMonitor,
} from "./sessionLifecycle";
import {
  allocateSlots,
  planSession,
  type SessionMode,
  type SessionPlan,
  type WorkerCapacity,
} from "./sessionModes";
import {
  DryRunRunPodAdapter,
  WorkerRegistry,
  provisionWithTracking,
  type GpuProviderAdapter,
  type ReconciliationReport,
} from "./workerRegistry";

export interface SessionRequest {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly streams?: number;
  readonly gpusPerStream?: number;
}

export interface SessionHandle {
  readonly sessionId: string;
  readonly plan: SessionPlan;
  readonly lifecycle: SessionLifecycle;
  /** Worker hosting each slot (baseline or autoscaled overflow). */
  readonly slotWorkers: readonly { slotIndex: number; workerId: string }[];
  readonly dryRun: boolean;
}

interface FleetWorker extends WorkerCapacity {
  usedGpus: number;
}

export const MAX_ORCHESTRATOR_SESSIONS = 256;

export class SessionCapacityError extends Error {
  public readonly status = 429;
  public readonly code = "too_many_sessions";
  public constructor() {
    super(`orchestrator session capacity reached (${MAX_ORCHESTRATOR_SESSIONS})`);
    this.name = "SessionCapacityError";
  }
}

export class SessionOrchestrator {
  public readonly metrics: WickMetrics;
  public readonly queue: ProvisioningQueue;
  public readonly registry = new WorkerRegistry();
  readonly #config: OrchestrationConfig;
  readonly #provider: GpuProviderAdapter;
  readonly #monitor: JarvisMonitor | undefined;
  readonly #fleet: FleetWorker[] = [];
  readonly #sessions = new Map<string, SessionHandle>();
  readonly #inflight = new Map<string, Promise<SessionHandle>>();
  readonly #ending = new Map<string, Promise<void>>();
  readonly #now: () => number;

  public constructor(options: {
    config: OrchestrationConfig;
    provider?: GpuProviderAdapter;
    queue?: ProvisioningQueue;
    metrics?: WickMetrics;
    monitor?: JarvisMonitor;
    now?: () => number;
  }) {
    this.#config = options.config;
    this.#now = options.now ?? Date.now;
    this.metrics = options.metrics ?? createWickMetrics();
    this.queue =
      options.queue ?? new InMemoryProvisioningQueue({ now: this.#now });
    this.#monitor = options.monitor;

    if (options.provider !== undefined && !options.provider.dryRun) {
      // A real provider may only be injected past the fail-closed gate.
      assertLiveAllowed(options.config);
      this.#provider = options.provider;
    } else {
      this.#provider =
        options.provider ?? new DryRunRunPodAdapter({ now: this.#now });
    }

    // One dedicated baseline worker (configurable count/size), always in
    // the fleet; capacity beyond it is autoscaled overflow.
    for (let i = 0; i < options.config.baselineWorkerCount; i += 1) {
      this.#fleet.push({
        workerId: `baseline-worker-${i + 1}`,
        totalGpus: options.config.baselineWorkerGpus,
        usedGpus: 0,
        baseline: true,
      });
    }
  }

  public get dryRun(): boolean {
    return this.#provider.dryRun;
  }

  public fleet(): readonly WorkerCapacity[] {
    return this.#fleet.map((worker) => ({ ...worker }));
  }

  public session(sessionId: string): SessionHandle | undefined {
    return this.#sessions.get(sessionId);
  }

  /**
   * Request a session: plan it, place slots on real capacity, provision
   * overflow through the idempotent queue, and bring it to streaming.
   * Re-requesting the same sessionId returns the existing handle —
   * sessions, like jobs, are idempotent. Concurrent requests for the
   * same id share one in-flight provisioning (no double allocation).
   */
  public async requestSession(request: SessionRequest): Promise<SessionHandle> {
    if (typeof request.sessionId !== "string" ||
        request.sessionId.length === 0 || request.sessionId.length > 128) {
      throw new Error("sessionId must be a short string");
    }
    const ending = this.#ending.get(request.sessionId);
    if (ending !== undefined) {
      await ending.catch(() => undefined);
    }
    const existing = this.#sessions.get(request.sessionId);
    if (existing !== undefined) return existing;
    const inflight = this.#inflight.get(request.sessionId);
    if (inflight !== undefined) return inflight;
    if (this.#sessions.size + this.#inflight.size >= MAX_ORCHESTRATOR_SESSIONS) {
      throw new SessionCapacityError();
    }
    const run = this.#requestSessionInner(request);
    this.#inflight.set(request.sessionId, run);
    try {
      return await run;
    } finally {
      if (this.#inflight.get(request.sessionId) === run) {
        this.#inflight.delete(request.sessionId);
      }
    }
  }

  async #requestSessionInner(request: SessionRequest): Promise<SessionHandle> {
    const plan = planSession(request.mode, {
      ...(request.streams !== undefined ? { streams: request.streams } : {}),
      ...(request.gpusPerStream !== undefined
        ? { gpusPerStream: request.gpusPerStream } : {}),
    });
    const lifecycle = new SessionLifecycle({
      sessionId: request.sessionId,
      mode: request.mode,
      ...(this.#monitor !== undefined ? { monitor: this.#monitor } : {}),
      now: this.#now,
    });
    this.metrics.gpuSessions.inc({
      session_mode: request.mode,
      state: "provisioning",
    });

    const startedAt = this.#now();
    const allocation = allocateSlots(plan, this.#fleet);
    const slotWorkers: { slotIndex: number; workerId: string }[] = [];
    const createdWorkerIds: string[] = [];
    let metricsState: "provisioning" | "streaming" = "provisioning";

    try {
      for (const assignment of allocation.assignments) {
        const worker = this.#fleet.find(
          (candidate) => candidate.workerId === assignment.workerId,
        );
        if (worker !== undefined) {
          worker.usedGpus += assignment.gpus;
        }
        slotWorkers.push({
          slotIndex: assignment.slotIndex,
          workerId: assignment.workerId,
        });
      }

      // Overflow: one idempotent provisioning job per unplaced slot.
      for (const slotIndex of allocation.overflowSlots) {
        this.queue.enqueue({
          sessionId: request.sessionId,
          mode: request.mode,
          slotIndex,
          gpus: plan.gpusPerStream,
        });
      }
      this.metrics.queueDepth.set({ queue: "provisioning" }, this.queue.depth());

      if (this.queue instanceof InMemoryProvisioningQueue) {
        // Filter to THIS session's jobs: another session's queued retry
        // must not land in this session's slotWorkers/fleet accounting.
        await this.queue.processDue(async (job) => {
          const record = await provisionWithTracking({
            provider: this.#provider,
            registry: this.registry,
            jobId: job.id,
            gpus: job.payload.gpus,
            sessionId: job.payload.sessionId,
            onSessionUpdate: async () => undefined,
          });
          this.#fleet.push({
            workerId: record.worker.workerId,
            totalGpus: record.worker.gpus,
            usedGpus: job.payload.gpus,
            baseline: false,
          });
          createdWorkerIds.push(record.worker.workerId);
          slotWorkers.push({
            slotIndex: job.payload.slotIndex,
            workerId: record.worker.workerId,
          });
          this.metrics.provisioningJobs.inc({
            session_mode: job.payload.mode,
            outcome: "completed",
          });
          return record.worker.workerId;
        }, (job) => job.payload.sessionId === request.sessionId);
      }
      this.metrics.queueDepth.set({ queue: "provisioning" }, this.queue.depth());
      this.metrics.provisioningDurationSeconds.observe(
        { session_mode: request.mode },
        Math.max(0, (this.#now() - startedAt) / 1000),
      );

      slotWorkers.sort((a, b) => a.slotIndex - b.slotIndex);
      if (slotWorkers.length !== plan.streamSlots) {
        throw new Error(
          `session ${request.sessionId}: provisioned ${slotWorkers.length}/${plan.streamSlots} slots`);
      }

      lifecycle.transition("streaming");
      metricsState = "streaming";
      this.metrics.gpuSessions.dec({
        session_mode: request.mode,
        state: "provisioning",
      });
      this.metrics.gpuSessions.inc({
        session_mode: request.mode,
        state: "streaming",
      });

      const handle: SessionHandle = {
        sessionId: request.sessionId,
        plan,
        lifecycle,
        slotWorkers,
        dryRun: this.dryRun,
      };
      this.#sessions.set(request.sessionId, handle);
      return handle;
    } catch (error) {
      // Failure cleanup: release baseline capacity and destroy overflow
      // workers created for this attempt. Without this, every failed
      // provisioning permanently leaked fleet GPUs and billing workers.
      for (const assignment of allocation.assignments) {
        const worker = this.#fleet.find(
          (candidate) => candidate.workerId === assignment.workerId,
        );
        if (worker !== undefined) {
          worker.usedGpus = Math.max(0, worker.usedGpus - assignment.gpus);
        }
      }
      for (const workerId of createdWorkerIds) {
        const idx = this.#fleet.findIndex((w) => w.workerId === workerId);
        if (idx >= 0) this.#fleet.splice(idx, 1);
        try {
          await this.#provider.destroyWorker(workerId);
          this.registry.markDestroyed(workerId);
        } catch { /* registry reconcile will flag it as orphan */ }
      }
      if (lifecycle.state === "provisioning" || lifecycle.state === "streaming") {
        try { lifecycle.transition("failed", "provisioning failed"); } catch { /* already terminal */ }
      }
      this.metrics.gpuSessions.dec({
        session_mode: request.mode,
        state: metricsState,
      });
      this.metrics.gpuSessions.inc({
        session_mode: request.mode,
        state: "failed",
      });
      this.#sessions.delete(request.sessionId);
      throw error;
    }
  }

  /** Drain and end a session, releasing its GPU capacity. Idempotent
   * under concurrency: parallel calls share one teardown. */
  public async endSession(sessionId: string): Promise<void> {
    const ending = this.#ending.get(sessionId);
    if (ending !== undefined) return ending;
    const run = this.#endSessionInner(sessionId);
    this.#ending.set(sessionId, run);
    try {
      await run;
    } finally {
      if (this.#ending.get(sessionId) === run) this.#ending.delete(sessionId);
    }
  }

  async #endSessionInner(sessionId: string): Promise<void> {
    const handle = this.#sessions.get(sessionId);
    if (handle === undefined) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    const wasStreaming = handle.lifecycle.state === "streaming";
    if (handle.lifecycle.state === "streaming" ||
        handle.lifecycle.state === "provisioning") {
      handle.lifecycle.transition("draining");
    }
    let destroyError: unknown;
    for (const slot of handle.slotWorkers) {
      const worker = this.#fleet.find(
        (candidate) => candidate.workerId === slot.workerId,
      );
      if (worker !== undefined) {
        worker.usedGpus = Math.max(0, worker.usedGpus - handle.plan.gpusPerStream);
        if (!worker.baseline && worker.usedGpus === 0) {
          // Autoscaled overflow scales back down; baseline never does.
          // A destroy failure must not strand the session in 'draining'
          // forever: finish teardown, then surface the error.
          const idx = this.#fleet.indexOf(worker);
          if (idx >= 0) this.#fleet.splice(idx, 1);
          try {
            await this.#provider.destroyWorker(worker.workerId);
            this.registry.markDestroyed(worker.workerId);
          } catch (e) {
            destroyError ??= e;
          }
        }
      }
    }
    if (handle.lifecycle.state === "draining") {
      handle.lifecycle.transition("ended");
    }
    if (wasStreaming) {
      this.metrics.gpuSessions.dec({
        session_mode: handle.plan.mode,
        state: "streaming",
      });
    }
    this.#sessions.delete(sessionId);
    if (destroyError !== undefined) throw destroyError;
  }

  /**
   * Reconcile provider reality vs registry + live sessions; publishes the
   * orphan count as a gauge so Prometheus alerts on it.
   */
  public async reconcile(): Promise<ReconciliationReport> {
    const providerWorkers = await this.#provider.listWorkers();
    const report = this.registry.reconcile(
      providerWorkers,
      new Set(this.#sessions.keys()),
    );
    this.metrics.orphanWorkers.set(
      { provider: this.#provider.provider },
      report.orphans.length,
    );
    return report;
  }
}
