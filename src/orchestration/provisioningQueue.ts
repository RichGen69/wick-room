/**
 * Provisioning queue — BullMQ semantics, dry-run adapter.
 *
 * Corrections baked in (2026-12-14 spec review):
 *   - stable, deterministic job IDs (same request → same ID, always),
 *   - retries with exponential backoff,
 *   - idempotent provisioning: enqueueing or processing the same job ID
 *     twice never provisions twice.
 *
 * Redis/BullMQ are not installed in this repo and no Redis exists yet, so
 * the shipped adapter is in-memory and dry-run, implementing the same
 * semantics behind the ProvisioningQueue interface. A BullMQ adapter can
 * implement this interface later (jobId = deterministic ID, attempts +
 * exponential backoff strategy) without callers changing. Nothing here
 * opens a network connection.
 */

import type { SessionMode } from "./sessionModes";

export interface ProvisionJobPayload {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly slotIndex: number;
  readonly gpus: number;
}

/**
 * Deterministic job ID: derived only from the request identity, so a
 * retried enqueue (client retry, API restart, duplicate submit) collides
 * with the original job instead of provisioning a second worker.
 */
export function deterministicJobId(payload: ProvisionJobPayload): string {
  // encodeURIComponent each component: a sessionId containing ":" could
  // otherwise collide with a different (session, mode, slot) tuple.
  return [
    "provision",
    encodeURIComponent(payload.sessionId),
    encodeURIComponent(payload.mode),
    `slot-${payload.slotIndex}`,
    `gpu-${payload.gpus}`,
  ].join(":");
}

/** Exponential backoff: base, 2*base, 4*base, ... capped. Pure. */
export function backoffDelayMs(
  attempt: number,
  baseMs = 1000,
  capMs = 60_000,
): number {
  if (attempt < 0 || !Number.isInteger(attempt)) {
    throw new Error("attempt must be a non-negative integer");
  }
  if (!Number.isFinite(baseMs) || baseMs < 0 || !Number.isFinite(capMs) || capMs < 0) {
    throw new Error("backoff base/cap must be finite and non-negative");
  }
  return Math.min(capMs, baseMs * 2 ** Math.min(attempt, 30));
}

export type JobState = "queued" | "active" | "completed" | "failed";

export interface ProvisionJob {
  readonly id: string;
  readonly payload: ProvisionJobPayload;
  state: JobState;
  attempts: number;
  nextAttemptAtMs: number;
  lastError: string | undefined;
  resultWorkerId: string | undefined;
  finishedAtMs: number | undefined;
}

export interface EnqueueResult {
  readonly job: ProvisionJob;
  /** True when an identical job already existed (idempotent dedupe). */
  readonly deduplicated: boolean;
}

export interface ProvisioningQueue {
  readonly kind: "in_memory_dry_run" | "bullmq";
  enqueue(payload: ProvisionJobPayload): EnqueueResult;
  get(jobId: string): ProvisionJob | undefined;
  depth(): number;
}

/**
 * In-memory dry-run queue. Processing is driven explicitly via
 * processDue() with an injected clock, so tests are deterministic and no
 * timers or network exist. The handler performs the (dry-run) provision;
 * a completed job's handler is never invoked again.
 */
export class InMemoryProvisioningQueue implements ProvisioningQueue {
  public readonly kind = "in_memory_dry_run" as const;
  readonly #jobs = new Map<string, ProvisionJob>();
  readonly #maxAttempts: number;
  readonly #baseBackoffMs: number;
  readonly #now: () => number;

  public constructor(options?: {
    maxAttempts?: number;
    baseBackoffMs?: number;
    now?: () => number;
  }) {
    const maxAttempts = options?.maxAttempts ?? 5;
    // NaN maxAttempts would retry forever (attempts >= NaN is false).
    this.#maxAttempts = Number.isInteger(maxAttempts)
      ? Math.min(20, Math.max(1, maxAttempts)) : 5;
    const baseBackoff = options?.baseBackoffMs ?? 1000;
    this.#baseBackoffMs = Number.isFinite(baseBackoff)
      ? Math.min(60_000, Math.max(0, baseBackoff)) : 1000;
    this.#now = options?.now ?? Date.now;
  }

  public enqueue(payload: ProvisionJobPayload): EnqueueResult {
    const id = deterministicJobId(payload);
    const existing = this.#jobs.get(id);
    if (existing !== undefined) {
      if (existing.state === "failed") {
        // A fresh request for the same slot revives a dead job instead
        // of deduping into a failure that can never provision.
        existing.state = "queued";
        existing.attempts = 0;
        existing.nextAttemptAtMs = this.#now();
        existing.lastError = undefined;
        existing.finishedAtMs = undefined;
        return { job: existing, deduplicated: false };
      }
      return { job: existing, deduplicated: true };
    }
    this.#pruneFinished();
    const job: ProvisionJob = {
      id,
      payload,
      state: "queued",
      attempts: 0,
      nextAttemptAtMs: this.#now(),
      lastError: undefined,
      resultWorkerId: undefined,
      finishedAtMs: undefined,
    };
    this.#jobs.set(id, job);
    return { job, deduplicated: false };
  }

  public get(jobId: string): ProvisionJob | undefined {
    return this.#jobs.get(jobId);
  }

  public depth(): number {
    let count = 0;
    for (const job of this.#jobs.values()) {
      if (job.state === "queued" || job.state === "active") {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Run every due job once. Handler returns the provisioned worker ID.
   * Failures reschedule with exponential backoff until maxAttempts, then
   * the job is failed (never silently dropped, never retried forever).
   */
  /** Bound retained history: finished jobs older than 1h (or oldest beyond cap) go. */
  #pruneFinished(): void {
    if (this.#jobs.size <= 1000) return;
    const cutoff = this.#now() - 3_600_000;
    for (const [id, job] of this.#jobs) {
      if ((job.state === "completed" || job.state === "failed") &&
          (job.finishedAtMs ?? 0) < cutoff) {
        this.#jobs.delete(id);
      }
    }
    for (const [id, job] of this.#jobs) {
      if (this.#jobs.size <= 1000) break;
      if (job.state === "completed" || job.state === "failed") {
        this.#jobs.delete(id);
      }
    }
  }

  public async processDue(
    handler: (job: ProvisionJob) => Promise<string>,
    filter?: (job: ProvisionJob) => boolean,
  ): Promise<ProvisionJob[]> {
    const processed: ProvisionJob[] = [];
    // Snapshot due jobs first: jobs enqueued by the handler mid-pass are
    // not processed until the next pass (no re-entrant runaway), and a
    // filter keeps one session's pass from consuming another's jobs.
    const due = [...this.#jobs.values()].filter(
      (job) => job.state === "queued" && job.nextAttemptAtMs <= this.#now() &&
        (filter === undefined || filter(job)),
    );
    for (const job of due) {
      if (job.state !== "queued") continue; // claimed by a concurrent pass
      job.state = "active";
      job.attempts += 1;
      try {
        job.resultWorkerId = await handler(job);
        job.state = "completed";
        job.lastError = undefined;
        job.finishedAtMs = this.#now();
      } catch (error) {
        job.lastError =
          error instanceof Error ? error.message : String(error);
        if (job.attempts >= this.#maxAttempts) {
          job.state = "failed";
          job.finishedAtMs = this.#now();
        } else {
          job.state = "queued";
          job.nextAttemptAtMs =
            this.#now() + backoffDelayMs(job.attempts - 1, this.#baseBackoffMs);
        }
      }
      processed.push(job);
    }
    return processed;
  }
}
