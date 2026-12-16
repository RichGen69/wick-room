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

export class SessionOrchestrator {
  public readonly metrics: WickMetrics;
  public readonly queue: ProvisioningQueue;
  public readonly registry = new WorkerRegistry();
  readonly #config: OrchestrationConfig;
  readonly #provider: GpuProviderAdapter;
  readonly #monitor: JarvisMonitor | undefined;
  readonly #fleet: FleetWorker[] = [];
  readonly #sessions = new Map<string, SessionHandle>();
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
   * sessions, like jobs, are idempotent.
   */
  public async requestSession(request: SessionRequest): Promise<SessionHandle> {
    const existing = this.#sessions.get(request.sessionId);
    if (existing !== undefined) {
      return existing;
    }

    const plan = planSession(request.mode, {
      ...(request.streams !== undefined ? { streams: request.streams } : {}),
      ...(request.gpusPerStream !== undefined
        ? { gpusPerStream: request.gpusPerStream }
        : {}),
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
        slotWorkers.push({
          slotIndex: job.payload.slotIndex,
          workerId: record.worker.workerId,
        });
        this.metrics.provisioningJobs.inc({
          session_mode: job.payload.mode,
          outcome: "completed",
        });
        return record.worker.workerId;
      });
    }
    this.metrics.queueDepth.set({ queue: "provisioning" }, this.queue.depth());
    this.metrics.provisioningDurationSeconds.observe(
      { session_mode: request.mode },
      Math.max(0, (this.#now() - startedAt) / 1000),
    );

    slotWorkers.sort((a, b) => a.slotIndex - b.slotIndex);
    if (slotWorkers.length !== plan.streamSlots) {
      lifecycle.transition("failed", "not all slots provisioned");
      this.metrics.gpuSessions.dec({
        session_mode: request.mode,
        state: "provisioning",
      });
      this.metrics.gpuSessions.inc({
        session_mode: request.mode,
        state: "failed",
      });
      throw new Error(
        `session ${request.sessionId}: provisioned ${slotWorkers.length}/${plan.streamSlots} slots`,
      );
    }

    lifecycle.transition("streaming");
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
  }

  /** Drain and end a session, releasing its GPU capacity. */
  public async endSession(sessionId: string): Promise<void> {
    const handle = this.#sessions.get(sessionId);
    if (handle === undefined) {
      throw new Error(`unknown session: ${sessionId}`);
    }
    handle.lifecycle.transition("draining");
    for (const slot of handle.slotWorkers) {
      const worker = this.#fleet.find(
        (candidate) => candidate.workerId === slot.workerId,
      );
      if (worker !== undefined) {
        worker.usedGpus = Math.max(0, worker.usedGpus - handle.plan.gpusPerStream);
        if (!worker.baseline && worker.usedGpus === 0) {
          // Autoscaled overflow scales back down; baseline never does.
          await this.#provider.destroyWorker(worker.workerId);
          this.registry.markDestroyed(worker.workerId);
          this.#fleet.splice(this.#fleet.indexOf(worker), 1);
        }
      }
    }
    handle.lifecycle.transition("ended");
    this.metrics.gpuSessions.dec({
      session_mode: handle.plan.mode,
      state: "streaming",
    });
    this.#sessions.delete(sessionId);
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
