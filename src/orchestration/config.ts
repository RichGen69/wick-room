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
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  // Strict: parseInt("4abc") === 4 silently accepted typos; huge values
  // would make the orchestrator allocate an absurd baseline fleet.
  if (!/^\d{1,9}$/.test(raw.trim())) {
    throw new FailClosedError([`${name} (must be a positive integer)`]);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    throw new FailClosedError([`${name} (must be 1..${max})`]);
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
  let apiHost: string | undefined;
  if (apiHostRaw !== undefined && apiHostRaw.trim() !== "") {
    apiHost = apiHostRaw.trim();
    // Hostname / IPv4 / IPv6 literal only — this value lands in scrape
    // config YAML and URLs, so whitespace/quotes/schemes are refused.
    if (!/^[A-Za-z0-9._-]+$/.test(apiHost) && !/^\[[0-9A-Fa-f:]+\]$/.test(apiHost) &&
        !/^[0-9A-Fa-f:]+$/.test(apiHost)) {
      throw new FailClosedError(["JARVIS_API_HOST (must be a hostname or IP literal)"]);
    }
  }

  const apiPortRaw = env["JARVIS_API_PORT"];
  let apiPort: number | undefined;
  if (apiPortRaw !== undefined && apiPortRaw.trim() !== "") {
    if (!/^\d{1,9}$/.test(apiPortRaw.trim())) {
      throw new FailClosedError(["JARVIS_API_PORT (must be 1-65535)"]);
    }
    const parsed = Number.parseInt(apiPortRaw.trim(), 10);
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
      64,
    ),
    baselineWorkerGpus: parsePositiveInt(
      env["WICK_BASELINE_WORKER_GPUS"],
      4,
      "WICK_BASELINE_WORKER_GPUS",
      64,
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
