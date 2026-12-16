/**
 * Orchestration configuration — dry-run by default, fail closed for live.
 *
 * Dry-run safety (Richard's directive, 2026-12-14): provisioning defaults
 * to dry-run. Real provider calls require ALL of: explicit live mode,
 * a RunPod API key, a Redis URL, and an explicit owner-approval flag.
 * Requesting live mode without them throws immediately, naming only the
 * missing variable names — never values. No credentials exist in this
 * codebase and none may be invented.
 */

export type OrchestrationMode = "dry_run" | "live";

export interface OrchestrationConfig {
  readonly mode: OrchestrationMode;
  /** Actual JARVIS API bind/advertise host, from config — never assumed. */
  readonly apiHost: string | undefined;
  /** Actual JARVIS API port, from config — never assumed (not 3000). */
  readonly apiPort: number | undefined;
  readonly baselineWorkerCount: number;
  readonly baselineWorkerGpus: number;
  readonly hasRunPodKey: boolean;
  readonly hasRedisUrl: boolean;
  readonly liveApproved: boolean;
}

export class FailClosedError extends Error {
  public readonly missing: readonly string[];

  public constructor(missing: readonly string[]) {
    super(
      `live orchestration refused (fail closed): missing ${missing.join(", ")}. ` +
        `Dry-run remains available; nothing was provisioned.`,
    );
    this.name = "FailClosedError";
    this.missing = missing;
  }
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value <= 0) {
    throw new FailClosedError([`${name} (must be a positive integer)`]);
  }
  return value;
}

export function loadOrchestrationConfig(
  env: Readonly<Record<string, string | undefined>>,
): OrchestrationConfig {
  // Kill switch: RUNPOD_DRY_RUN=true forces dry-run no matter what else
  // is configured — all provisioning becomes simulated, no pods created.
  const killSwitch = env["RUNPOD_DRY_RUN"] === "true";
  const mode: OrchestrationMode =
    !killSwitch && env["WICK_ORCHESTRATION_MODE"] === "live"
      ? "live"
      : "dry_run";

  const apiHostRaw = env["JARVIS_API_HOST"];
  const apiHost =
    apiHostRaw !== undefined && apiHostRaw.trim() !== ""
      ? apiHostRaw.trim()
      : undefined;

  const apiPortRaw = env["JARVIS_API_PORT"];
  let apiPort: number | undefined;
  if (apiPortRaw !== undefined && apiPortRaw.trim() !== "") {
    const parsed = Number.parseInt(apiPortRaw, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new FailClosedError(["JARVIS_API_PORT (must be 1-65535)"]);
    }
    apiPort = parsed;
  }

  const config: OrchestrationConfig = {
    mode,
    apiHost,
    apiPort,
    baselineWorkerCount: parsePositiveInt(
      env["WICK_BASELINE_WORKERS"],
      1,
      "WICK_BASELINE_WORKERS",
    ),
    baselineWorkerGpus: parsePositiveInt(
      env["WICK_BASELINE_WORKER_GPUS"],
      4,
      "WICK_BASELINE_WORKER_GPUS",
    ),
    hasRunPodKey: (env["RUNPOD_API_KEY"] ?? "").trim() !== "",
    hasRedisUrl: (env["REDIS_URL"] ?? "").trim() !== "",
    liveApproved: env["WICK_ORCHESTRATION_LIVE_APPROVED"] === "true",
  };

  if (config.mode === "live") {
    assertLiveAllowed(config);
  }
  return config;
}

/**
 * The gate every real-provider path must pass. Throws FailClosedError
 * unless live mode was explicitly requested AND credentials AND owner
 * approval are all present.
 */
export function assertLiveAllowed(config: OrchestrationConfig): void {
  const missing: string[] = [];
  if (config.mode !== "live") {
    missing.push("WICK_ORCHESTRATION_MODE=live");
  }
  if (!config.hasRunPodKey) {
    missing.push("RUNPOD_API_KEY");
  }
  if (!config.hasRedisUrl) {
    missing.push("REDIS_URL");
  }
  if (!config.liveApproved) {
    missing.push("WICK_ORCHESTRATION_LIVE_APPROVED=true (owner approval)");
  }
  if (missing.length > 0) {
    throw new FailClosedError(missing);
  }
}
