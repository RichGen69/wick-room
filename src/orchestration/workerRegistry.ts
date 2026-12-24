/**
 * GPU worker registry + provider adapter — orphan-proof by construction.
 *
 * Correction baked in (2026-12-14 spec review): provider-created workers
 * are tracked in this registry the moment the provider creates them,
 * BEFORE any session/database update. If that later update fails, the
 * worker is still known, flagged, and reconcilable — a failed DB write
 * can never leave an orphaned (billing) GPU instance nobody knows about.
 *
 * The shipped provider adapter is a DRY-RUN RunPod simulation: it mints
 * clearly-labelled `dryrun-worker-*` records in memory and makes no
 * network calls. A real RunPod adapter implements the same interface
 * behind assertLiveAllowed() (see config.ts) once Richard supplies an
 * account, key (secure entry), and GPU budget approval.
 */

export interface ProviderWorker {
  readonly workerId: string;
  readonly provider: "runpod";
  readonly gpus: number;
  readonly createdAtMs: number;
  /** True for simulated workers. Simulated data is always labelled. */
  readonly dryRun: boolean;
}

export interface GpuProviderAdapter {
  readonly provider: "runpod";
  readonly dryRun: boolean;
  createWorker(request: { gpus: number; jobId: string }): Promise<ProviderWorker>;
  listWorkers(): Promise<ProviderWorker[]>;
  destroyWorker(workerId: string): Promise<void>;
}

/** Dry-run RunPod simulation. No network, no billing, labelled dry-run. */
export class DryRunRunPodAdapter implements GpuProviderAdapter {
  public readonly provider = "runpod" as const;
  public readonly dryRun = true;
  readonly #workers = new Map<string, ProviderWorker>();
  readonly #byJobId = new Map<string, string>();
  #sequence = 0;
  readonly #now: () => number;

  public constructor(options?: { now?: () => number }) {
    this.#now = options?.now ?? Date.now;
  }

  public async createWorker(request: {
    gpus: number;
    jobId: string;
  }): Promise<ProviderWorker> {
    if (!Number.isInteger(request.gpus) || request.gpus < 1 || request.gpus > 64 ||
        typeof request.jobId !== "string" || request.jobId.length === 0 ||
        request.jobId.length > 256) {
      throw new Error("createWorker: gpus must be an integer in 1..64 and jobId a short string");
    }
    // Idempotent at the provider boundary too: the same job ID returns
    // the same worker instead of creating a second one.
    const existingId = this.#byJobId.get(request.jobId);
    if (existingId !== undefined) {
      const existing = this.#workers.get(existingId);
      if (existing !== undefined) {
        return existing;
      }
    }
    this.#sequence += 1;
    const worker: ProviderWorker = {
      workerId: `dryrun-worker-${this.#sequence}`,
      provider: "runpod",
      gpus: request.gpus,
      createdAtMs: this.#now(),
      dryRun: true,
    };
    this.#workers.set(worker.workerId, worker);
    this.#byJobId.set(request.jobId, worker.workerId);
    return worker;
  }

  public async listWorkers(): Promise<ProviderWorker[]> {
    return [...this.#workers.values()];
  }

  public async destroyWorker(workerId: string): Promise<void> {
    this.#workers.delete(workerId);
    for (const [jobId, id] of this.#byJobId) {
      if (id === workerId) this.#byJobId.delete(jobId);
    }
  }
}

export type WorkerRecordState =
  | "provisioned_unattached"
  | "attached"
  | "destroyed";

export interface WorkerRecord {
  readonly worker: ProviderWorker;
  readonly jobId: string;
  state: WorkerRecordState;
  sessionId: string | undefined;
  /** Set when a downstream update failed after provider creation. */
  attachError: string | undefined;
}

export interface ReconciliationReport {
  /** At the provider but unknown/unattached here — potential orphans. */
  readonly orphans: readonly ProviderWorker[];
  /** Tracked as live here but absent at the provider. */
  readonly missing: readonly WorkerRecord[];
  readonly healthy: number;
}

export class WorkerRegistry {
  readonly #records = new Map<string, WorkerRecord>();

  /**
   * Record a provider-created worker IMMEDIATELY, before any session or
   * database update. This ordering is the orphan cure.
   */
  public recordProviderWorker(worker: ProviderWorker, jobId: string): WorkerRecord {
    const existing = this.#records.get(worker.workerId);
    if (existing !== undefined) {
      return existing;
    }
    const record: WorkerRecord = {
      worker,
      jobId,
      state: "provisioned_unattached",
      sessionId: undefined,
      attachError: undefined,
    };
    this.#records.set(worker.workerId, record);
    // Bound retained history: prune oldest destroyed records beyond cap.
    if (this.#records.size > 2000) {
      for (const [id, r] of this.#records) {
        if (this.#records.size <= 2000) break;
        if (r.state === "destroyed") this.#records.delete(id);
      }
    }
    return record;
  }

  public attachToSession(workerId: string, sessionId: string): WorkerRecord {
    const record = this.#mustGet(workerId);
    if (record.state === "destroyed") {
      throw new Error(`worker ${workerId} is destroyed and cannot be attached`);
    }
    record.sessionId = sessionId;
    record.state = "attached";
    record.attachError = undefined;
    return record;
  }

  /** Record that the downstream update failed; worker stays tracked. */
  public markAttachFailed(workerId: string, error: string): WorkerRecord {
    const record = this.#mustGet(workerId);
    record.attachError = error;
    if (record.state !== "destroyed") {
      record.state = "provisioned_unattached";
    }
    return record;
  }

  public markDestroyed(workerId: string): WorkerRecord {
    const record = this.#mustGet(workerId);
    record.state = "destroyed";
    return record;
  }

  public get(workerId: string): WorkerRecord | undefined {
    return this.#records.get(workerId);
  }

  public records(): WorkerRecord[] {
    return [...this.#records.values()];
  }

  /**
   * Compare provider reality against the registry and known sessions.
   * Anything at the provider without an attached, known session is an
   * orphan to destroy or adopt — flagged, never silently billed.
   */
  public reconcile(
    providerWorkers: readonly ProviderWorker[],
    knownSessionIds: ReadonlySet<string>,
  ): ReconciliationReport {
    const orphans: ProviderWorker[] = [];
    let healthy = 0;
    const providerIds = new Set<string>();
    for (const worker of providerWorkers) {
      providerIds.add(worker.workerId);
      const record = this.#records.get(worker.workerId);
      if (
        record === undefined ||
        record.state === "destroyed" ||
        record.sessionId === undefined ||
        !knownSessionIds.has(record.sessionId)
      ) {
        orphans.push(worker);
      } else {
        healthy += 1;
      }
    }
    const missing = this.records().filter(
      (record) =>
        record.state !== "destroyed" && !providerIds.has(record.worker.workerId),
    );
    return { orphans, missing, healthy };
  }

  #mustGet(workerId: string): WorkerRecord {
    const record = this.#records.get(workerId);
    if (record === undefined) {
      throw new Error(`unknown worker: ${workerId}`);
    }
    return record;
  }
}

/**
 * Provision with orphan-proof ordering:
 *   1. provider creates worker (idempotent by jobId),
 *   2. registry records it immediately,
 *   3. downstream session update runs; if it throws, the worker remains
 *      tracked and flagged for reconciliation instead of orphaned.
 */
export async function provisionWithTracking(options: {
  provider: GpuProviderAdapter;
  registry: WorkerRegistry;
  jobId: string;
  gpus: number;
  sessionId: string;
  onSessionUpdate: (worker: ProviderWorker) => Promise<void>;
}): Promise<WorkerRecord> {
  const worker = await options.provider.createWorker({
    gpus: options.gpus,
    jobId: options.jobId,
  });
  const record = options.registry.recordProviderWorker(worker, options.jobId);
  try {
    await options.onSessionUpdate(worker);
    return options.registry.attachToSession(worker.workerId, options.sessionId);
  } catch (error) {
    options.registry.markAttachFailed(
      worker.workerId,
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}
