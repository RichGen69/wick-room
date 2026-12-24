/**
 * Unreal animation cues — fired / gated / failed accounting.
 *
 * Correction baked in (2026-12-14 spec review): every cue outcome is
 * tracked. A cue is:
 *   fired  — dispatched to Unreal,
 *   gated  — deliberately withheld by a gate (e.g. session not streaming,
 *            containment hold) — counted, never silently dropped,
 *   failed — dispatch attempted and errored.
 *
 * The shipped dispatcher is dry-run: no gRPC client exists in this repo
 * and no Unreal instance is connected. It records outcomes in a ledger
 * and (optionally) Prometheus counters so the accounting is real even
 * while the transport is not wired.
 */

export type CueOutcome = "fired" | "gated" | "failed";

export interface AnimationCue {
  readonly cueId: string;
  readonly sessionId: string;
  readonly animation: string;
  readonly atMs: number;
}

export interface CueRecord {
  readonly cue: AnimationCue;
  readonly outcome: CueOutcome;
  readonly detail: string | undefined;
}

export const MAX_CUE_RECORDS = 1000;

export class CueLedger {
  public readonly records: CueRecord[] = [];
  readonly #counts: Record<CueOutcome, number> = {
    fired: 0,
    gated: 0,
    failed: 0,
  };

  public record(cue: AnimationCue, outcome: CueOutcome, detail?: string): CueRecord {
    if (outcome !== "fired" && outcome !== "gated" && outcome !== "failed") {
      throw new Error(`unknown cue outcome: ${String(outcome)}`);
    }
    const entry: CueRecord = { cue, outcome, detail };
    this.records.push(entry);
    if (this.records.length > MAX_CUE_RECORDS) {
      this.records.splice(0, this.records.length - MAX_CUE_RECORDS);
    }
    this.#counts[outcome] += 1; // totals keep counting past the ring cap
    return entry;
  }

  public count(outcome: CueOutcome): number {
    return this.#counts[outcome];
  }

  public summary(): Readonly<Record<CueOutcome, number>> {
    return { ...this.#counts };
  }
}

export interface CueDispatchResult {
  readonly outcome: CueOutcome;
  readonly detail: string | undefined;
  /** True while no real Unreal gRPC transport is connected. */
  readonly dryRun: boolean;
}

/**
 * Dry-run cue dispatcher. The gate decides fired-vs-gated; the transport
 * hook simulates the gRPC call and may throw to exercise the failed path.
 * In production the hook is replaced by the real Unreal gRPC client —
 * the ledger/metrics accounting around it does not change.
 */
export class DryRunCueDispatcher {
  public readonly dryRun = true;
  readonly #ledger: CueLedger;
  readonly #gate: (cue: AnimationCue) => boolean;
  readonly #transport: (cue: AnimationCue) => Promise<void>;
  readonly #onOutcome: ((outcome: CueOutcome) => void) | undefined;

  public constructor(options: {
    ledger: CueLedger;
    /** Return false to gate (withhold) the cue. Default: always fire. */
    gate?: (cue: AnimationCue) => boolean;
    /** Simulated transport. Default: succeeds without any network. */
    transport?: (cue: AnimationCue) => Promise<void>;
    onOutcome?: (outcome: CueOutcome) => void;
  }) {
    this.#ledger = options.ledger;
    this.#gate = options.gate ?? (() => true);
    this.#transport = options.transport ?? (async () => undefined);
    this.#onOutcome = options.onOutcome;
  }

  public async dispatch(cue: AnimationCue): Promise<CueDispatchResult> {
    let outcome: CueOutcome;
    let detail: string | undefined;
    let gateOpen: boolean;
    try {
      gateOpen = this.#gate(cue);
    } catch (error) {
      // A throwing gate is a failed cue, recorded — never an unrecorded
      // exception escaping the accounting this class exists to keep.
      outcome = "failed";
      detail = `cue gate threw: ${error instanceof Error ? error.message : String(error)}`;
      this.#ledger.record(cue, outcome, detail);
      try { this.#onOutcome?.(outcome); } catch { /* metrics hook must not break dispatch */ }
      return { outcome, detail, dryRun: true };
    }
    if (!gateOpen) {
      outcome = "gated";
      detail = "withheld by cue gate";
    } else {
      try {
        await this.#transport(cue);
        outcome = "fired";
      } catch (error) {
        outcome = "failed";
        detail = error instanceof Error ? error.message : String(error);
      }
    }
    this.#ledger.record(cue, outcome, detail);
    try { this.#onOutcome?.(outcome); } catch { /* metrics hook must not break dispatch */ }
    return { outcome, detail, dryRun: true };
  }
}
