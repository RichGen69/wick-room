/**
 * GET /api/metrics — Prometheus exposition endpoint.
 *
 * Next.js route-handler shape (web-standards Request/Response), matching
 * src/app/api/room/turn/route.ts. Serves the shared Wick metrics registry
 * in Prometheus text format. Labels are bounded enums only — no user_id
 * or any per-user identifier ever appears here (enforced in
 * src/observability/metrics.ts).
 *
 * Scrape target: the API's actual configured JARVIS_API_HOST /
 * JARVIS_API_PORT — see src/observability/scrapeConfig.ts. Never an
 * assumed localhost:3000.
 */

import {
  createWickMetrics,
  type WickMetrics,
} from "../../../observability/metrics";

let sharedMetrics: WickMetrics | undefined;

/** The process-wide metrics set the orchestrator writes into. */
export function getSharedMetrics(): WickMetrics {
  sharedMetrics ??= createWickMetrics();
  return sharedMetrics;
}

export function setSharedMetrics(metrics: WickMetrics): void {
  sharedMetrics = metrics;
}

export async function GET(): Promise<Response> {
  return new Response(getSharedMetrics().registry.render(), {
    status: 200,
    headers: {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
    },
  });
}
