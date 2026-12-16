/**
 * Prometheus scrape config generation.
 *
 * Correction baked in (2026-12-14 spec review): the scrape target is the
 * API's ACTUAL configured service address and port, taken from config/env
 * (JARVIS_API_HOST / JARVIS_API_PORT). It is never an assumed
 * localhost:3000. If host or port is not configured, generation fails
 * loudly instead of emitting a target that silently scrapes nothing.
 */

import type { OrchestrationConfig } from "../orchestration/config";

export class ScrapeConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ScrapeConfigError";
  }
}

export interface ScrapeTargetOptions {
  readonly jobName?: string;
  readonly metricsPath?: string;
  readonly scrapeIntervalSeconds?: number;
}

export function renderPrometheusScrapeConfig(
  config: Pick<OrchestrationConfig, "apiHost" | "apiPort">,
  options?: ScrapeTargetOptions,
): string {
  const missing: string[] = [];
  if (config.apiHost === undefined) {
    missing.push("JARVIS_API_HOST");
  }
  if (config.apiPort === undefined) {
    missing.push("JARVIS_API_PORT");
  }
  if (missing.length > 0) {
    throw new ScrapeConfigError(
      `cannot render scrape config: ${missing.join(", ")} not configured. ` +
        `The target must be the API's actual service address/port; ` +
        `no default (such as localhost:3000) is ever assumed.`,
    );
  }
  const host = config.apiHost as string;
  const port = config.apiPort as number;
  const jobName = options?.jobName ?? "wick-jarvis-api";
  const metricsPath = options?.metricsPath ?? "/api/metrics";
  const interval = options?.scrapeIntervalSeconds ?? 15;

  return [
    "# Generated from JARVIS_API_HOST / JARVIS_API_PORT — the API's actual",
    "# configured service address. Do not hand-edit to an assumed address.",
    "scrape_configs:",
    `  - job_name: "${jobName}"`,
    `    metrics_path: "${metricsPath}"`,
    `    scrape_interval: ${interval}s`,
    "    static_configs:",
    `      - targets: ["${host}:${port}"]`,
    "",
  ].join("\n");
}
