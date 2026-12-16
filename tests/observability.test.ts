import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MetricsLabelError,
  MetricsRegistry,
  createWickMetrics,
} from "../src/observability/metrics";
import {
  ScrapeConfigError,
  renderPrometheusScrapeConfig,
} from "../src/observability/scrapeConfig";
import { loadOrchestrationConfig } from "../src/orchestration/config";
import { GET, setSharedMetrics } from "../src/app/api/metrics/route";

describe("metrics: no user_id label, ever", () => {
  test("defining a metric with user_id label is rejected", () => {
    const registry = new MetricsRegistry();
    assert.throws(
      () => registry.counter("bad_total", "bad", ["user_id"]),
      MetricsLabelError,
    );
    assert.throws(
      () => registry.gauge("bad_gauge", "bad", ["account_id"]),
      MetricsLabelError,
    );
    assert.throws(
      () => registry.counter("bad2_total", "bad", ["session_id"]),
      MetricsLabelError,
    );
  });

  test("undeclared labels at call time are rejected", () => {
    const metrics = createWickMetrics();
    assert.throws(
      () =>
        metrics.apiRequests.inc({
          route_class: "room_turn",
          outcome: "ok",
          user_id: "someone",
        }),
      MetricsLabelError,
    );
  });

  test("exposition contains bounded labels only, no identifiers", () => {
    const metrics = createWickMetrics();
    metrics.apiRequests.inc({ route_class: "room_turn", outcome: "ok" });
    metrics.provisioningJobs.inc({
      session_mode: "quadruple",
      outcome: "completed",
    });
    metrics.gpuSessions.set({ session_mode: "quadruple", state: "streaming" }, 1);
    metrics.unrealCues.inc({ outcome: "fired" });
    metrics.unrealCues.inc({ outcome: "gated" });
    metrics.unrealCues.inc({ outcome: "failed" });
    metrics.provisioningDurationSeconds.observe(
      { session_mode: "quadruple" },
      1.25,
    );
    const text = metrics.registry.render();
    assert.ok(!text.includes("user_id"));
    assert.ok(!text.includes("account_id"));
    assert.ok(
      text.includes(
        'wick_provisioning_jobs_total{session_mode="quadruple",outcome="completed"} 1',
      ),
    );
    assert.ok(text.includes("# TYPE wick_gpu_sessions gauge"));
    assert.ok(text.includes('wick_unreal_cues_total{outcome="gated"} 1'));
    assert.ok(text.includes("wick_provisioning_duration_seconds_bucket"));
    assert.ok(text.includes("wick_provisioning_duration_seconds_count"));
  });

  test("series cardinality is capped", () => {
    const registry = new MetricsRegistry({ maxSeriesPerMetric: 2 });
    const counter = registry.counter("capped_total", "capped", ["outcome"]);
    counter.inc({ outcome: "a" });
    counter.inc({ outcome: "b" });
    assert.throws(() => counter.inc({ outcome: "c" }), MetricsLabelError);
  });

  test("GET /api/metrics serves exposition", async () => {
    setSharedMetrics(createWickMetrics());
    const response = await GET();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/plain/);
    const body = await response.text();
    assert.ok(body.includes("wick_api_requests_total"));
    assert.ok(!body.includes("user_id"));
  });
});

describe("scrape config: actual address, never assumed localhost:3000", () => {
  test("renders configured host/port", () => {
    const config = loadOrchestrationConfig({
      JARVIS_API_HOST: "jarvis.internal",
      JARVIS_API_PORT: "8443",
    });
    const yaml = renderPrometheusScrapeConfig(config);
    assert.ok(yaml.includes('targets: ["jarvis.internal:8443"]'));
    assert.ok(yaml.includes('metrics_path: "/api/metrics"'));
    assert.ok(!yaml.includes("localhost:3000"));
  });

  test("unconfigured target fails loudly instead of assuming", () => {
    const config = loadOrchestrationConfig({});
    assert.throws(() => renderPrometheusScrapeConfig(config), ScrapeConfigError);
    assert.throws(
      () =>
        renderPrometheusScrapeConfig(
          loadOrchestrationConfig({ JARVIS_API_HOST: "jarvis.internal" }),
        ),
      ScrapeConfigError,
    );
  });
});
