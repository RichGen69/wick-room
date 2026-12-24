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
  // Every interpolated value is validated: this string is YAML, and a
  // quote/newline in host/job/path would inject arbitrary scrape config.
  const hostOk = /^[A-Za-z0-9._-]+$/.test(host) || /^\[[0-9A-Fa-f:]+\]$/.test(host) ||
    /^[0-9A-Fa-f:]+$/.test(host);
  if (!hostOk) throw new ScrapeConfigError(`invalid scrape host: ${host.slice(0, 64)}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ScrapeConfigError("scrape port must be 1..65535");
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(jobName)) {
    throw new ScrapeConfigError("jobName must be 1..64 chars of [A-Za-z0-9._-]");
  }
  if (!/^\/[A-Za-z0-9._\/-]{0,128}$/.test(metricsPath) || metricsPath.includes("..")) {
    throw new ScrapeConfigError("metricsPath must be a simple absolute path");
  }
  if (!Number.isInteger(interval) || interval < 1 || interval > 3600) {
    throw new ScrapeConfigError("scrapeIntervalSeconds must be an integer in 1..3600");
  }
  const target = host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;

  return [
    "# Generated from JARVIS_API_HOST / JARVIS_API_PORT — the API's actual",
    "# configured service address. Do not hand-edit to an assumed address.",
    "scrape_configs:",
    `  - job_name: "${jobName}"`,
    `    metrics_path: "${metricsPath}"`,
    `    scrape_interval: ${interval}s`,
    "    static_configs:",
    `      - targets: ["${target}"]`,
    "",
  ].join("\n");
}
