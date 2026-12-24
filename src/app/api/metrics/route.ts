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

export async function GET(request?: Request): Promise<Response> {
  // Optional bearer gate: set METRICS_TOKEN when the endpoint is reachable
  // beyond a trusted scrape network. Unset = open (local/dev default).
  const expected = process.env["METRICS_TOKEN"]?.trim();
  if (expected) {
    const header = request?.headers.get("authorization") ?? "";
    const provided = /^bearer /i.test(header) ? header.slice(7) : "";
    let diff = provided.length ^ expected.length;
    for (let i = 0; i < Math.max(provided.length, expected.length); i += 1) {
      diff |= (provided.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
    }
    if (diff !== 0) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
  }
  return new Response(getSharedMetrics().registry.render(), {
    status: 200,
    headers: {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
    },
  });
}
