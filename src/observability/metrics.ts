/**
 * Prometheus metrics — bounded labels only, by construction.
 *
 * Correction baked in (2026-12-14 spec review): NO per-user identifier may
 * ever be a label. `user_id` (and account/session/email/etc.) as a label
 * creates unbounded series cardinality and exposes identifiers in the
 * exposition. This registry rejects forbidden label names at definition
 * time, caps labels per metric and series per metric, and only accepts
 * label names declared up front — callers cannot invent labels at runtime.
 *
 * Allowed label dimensions are bounded enums: route class, session mode,
 * outcome, provider, queue. Nothing here phones home; rendering produces
 * the standard Prometheus text exposition for a scrape endpoint.
 */

export type LabelSet = Readonly<Record<string, string>>;

/** Label names that must never appear on any metric. */
export const FORBIDDEN_LABEL_NAMES: ReadonlySet<string> = new Set([
  "user_id",
  "userid",
  "account_id",
  "session_id",
  "email",
  "username",
  "ip",
  "ip_address",
  "character_id",
  "request_id",
  "trace_id",
]);

const LABEL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const METRIC_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const MAX_LABELS_PER_METRIC = 6;
const MAX_LABEL_VALUE_LENGTH = 64;
const DEFAULT_MAX_SERIES_PER_METRIC = 256;

export class MetricsLabelError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MetricsLabelError";
  }
}

function validateMetricDefinition(
  name: string,
  labelNames: readonly string[],
): void {
  if (!METRIC_NAME_PATTERN.test(name)) {
    throw new MetricsLabelError(`invalid metric name: ${name}`);
  }
  if (labelNames.length > MAX_LABELS_PER_METRIC) {
    throw new MetricsLabelError(
      `metric ${name} declares ${labelNames.length} labels; max is ${MAX_LABELS_PER_METRIC}`,
    );
  }
  if (new Set(labelNames).size !== labelNames.length) {
    throw new MetricsLabelError(`metric ${name} declares duplicate label names`);
  }
  for (const label of labelNames) {
    if (!LABEL_NAME_PATTERN.test(label)) {
      throw new MetricsLabelError(`invalid label name on ${name}: ${label}`);
    }
    if (FORBIDDEN_LABEL_NAMES.has(label.toLowerCase())) {
      throw new MetricsLabelError(
        `label "${label}" on ${name} is forbidden: per-user identifiers ` +
          `must never be Prometheus labels (cardinality + exposure)`,
      );
    }
  }
}

function seriesKey(
  metricName: string,
  declared: readonly string[],
  labels: LabelSet,
): string {
  for (const key of Object.keys(labels)) {
    if (!declared.includes(key)) {
      throw new MetricsLabelError(
        `metric ${metricName} does not declare label "${key}"; ` +
          `labels are fixed at definition time`,
      );
    }
  }
  const parts: string[] = [];
  for (const label of declared) {
    const value = labels[label];
    if (value === undefined || value.length === 0) {
      throw new MetricsLabelError(
        `metric ${metricName} requires a non-empty "${label}" label`,
      );
    }
    if (value.length > MAX_LABEL_VALUE_LENGTH) {
      throw new MetricsLabelError(
        `label "${label}" value on ${metricName} exceeds ${MAX_LABEL_VALUE_LENGTH} chars`,
      );
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      // Control chars (incl. CR) in label values break exposition parsing
      // and can forge extra series lines.
      throw new MetricsLabelError(
        `label "${label}" value on ${metricName} contains control characters`,
      );
    }
    parts.push(`${label}="${escapeLabelValue(value)}"`);
  }
  return parts.length > 0 ? `${metricName}{${parts.join(",")}}` : metricName;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
    .replace(/\n/g, "\\n").replace(/\r/g, "\\r");
}

function assertFinite(metricName: string, value: number): void {
  // NaN/Infinity poison a series forever and render invalid exposition.
  if (!Number.isFinite(value)) {
    throw new MetricsLabelError(`metric ${metricName} value must be finite`);
  }
}

interface SeriesStore {
  readonly declared: readonly string[];
  readonly values: Map<string, number>;
  readonly maxSeries: number;
}

function touchSeries(store: SeriesStore, key: string, metricName: string): void {
  if (!store.values.has(key)) {
    if (store.values.size >= store.maxSeries) {
      throw new MetricsLabelError(
        `metric ${metricName} exceeded ${store.maxSeries} series; ` +
          `label values must stay bounded enums`,
      );
    }
    store.values.set(key, 0);
  }
}

export interface CounterHandle {
  inc(labels: LabelSet, amount?: number): void;
  value(labels: LabelSet): number;
}

export interface GaugeHandle {
  set(labels: LabelSet, value: number): void;
  inc(labels: LabelSet, amount?: number): void;
  dec(labels: LabelSet, amount?: number): void;
  value(labels: LabelSet): number;
}

export interface HistogramHandle {
  observe(labels: LabelSet, value: number): void;
  count(labels: LabelSet): number;
}

interface MetricDefinition {
  readonly name: string;
  readonly help: string;
  readonly type: "counter" | "gauge" | "histogram";
  readonly store: SeriesStore;
  readonly buckets?: readonly number[];
  readonly histogramData?: Map<
    string,
    { bucketCounts: number[]; sum: number; count: number }
  >;
}

export class MetricsRegistry {
  readonly #definitions = new Map<string, MetricDefinition>();
  readonly #maxSeriesPerMetric: number;

  public constructor(options?: { maxSeriesPerMetric?: number }) {
    const max = options?.maxSeriesPerMetric ?? DEFAULT_MAX_SERIES_PER_METRIC;
    // NaN here would disable the series cap (size >= NaN is always false).
    this.#maxSeriesPerMetric = Number.isInteger(max)
      ? Math.min(10_000, Math.max(1, max)) : DEFAULT_MAX_SERIES_PER_METRIC;
  }

  #define(definition: MetricDefinition): MetricDefinition {
    validateMetricDefinition(definition.name, definition.store.declared);
    if (this.#definitions.has(definition.name)) {
      throw new MetricsLabelError(`metric already defined: ${definition.name}`);
    }
    this.#definitions.set(definition.name, definition);
    return definition;
  }

  #store(labelNames: readonly string[]): SeriesStore {
    return {
      declared: [...labelNames],
      values: new Map(),
      maxSeries: this.#maxSeriesPerMetric,
    };
  }

  public counter(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
  ): CounterHandle {
    const definition = this.#define({
      name,
      help,
      type: "counter",
      store: this.#store(labelNames),
    });
    return {
      inc: (labels, amount = 1) => {
        assertFinite(name, amount);
        if (amount < 0) {
          throw new MetricsLabelError(`counter ${name} cannot decrease`);
        }
        const key = seriesKey(name, definition.store.declared, labels);
        touchSeries(definition.store, key, name);
        definition.store.values.set(
          key,
          (definition.store.values.get(key) ?? 0) + amount,
        );
      },
      value: (labels) =>
        definition.store.values.get(
          seriesKey(name, definition.store.declared, labels),
        ) ?? 0,
    };
  }

  public gauge(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
  ): GaugeHandle {
    const definition = this.#define({
      name,
      help,
      type: "gauge",
      store: this.#store(labelNames),
    });
    const adjust = (labels: LabelSet, delta: number): void => {
      assertFinite(name, delta);
      const key = seriesKey(name, definition.store.declared, labels);
      touchSeries(definition.store, key, name);
      definition.store.values.set(
        key,
        (definition.store.values.get(key) ?? 0) + delta,
      );
    };
    return {
      set: (labels, value) => {
        assertFinite(name, value);
        const key = seriesKey(name, definition.store.declared, labels);
        touchSeries(definition.store, key, name);
        definition.store.values.set(key, value);
      },
      inc: (labels, amount = 1) => adjust(labels, amount),
      dec: (labels, amount = 1) => adjust(labels, -amount),
      value: (labels) =>
        definition.store.values.get(
          seriesKey(name, definition.store.declared, labels),
        ) ?? 0,
    };
  }

  public histogram(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    buckets: readonly number[] = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60],
  ): HistogramHandle {
    if (buckets.length === 0 || buckets.length > 64 ||
        buckets.some((b) => !Number.isFinite(b))) {
      throw new MetricsLabelError(
        `histogram ${name} buckets must be 1..64 finite numbers`);
    }
    const sortedBuckets = [...new Set(buckets)].sort((a, b) => a - b);
    const definition = this.#define({
      name,
      help,
      type: "histogram",
      store: this.#store(labelNames),
      buckets: sortedBuckets,
      histogramData: new Map(),
    });
    const data = definition.histogramData;
    if (data === undefined) {
      throw new Error("histogram data store missing");
    }
    return {
      observe: (labels, value) => {
        assertFinite(name, value);
        const key = seriesKey(name, definition.store.declared, labels);
        touchSeries(definition.store, key, name);
        let entry = data.get(key);
        if (entry === undefined) {
          entry = {
            bucketCounts: sortedBuckets.map(() => 0),
            sum: 0,
            count: 0,
          };
          data.set(key, entry);
        }
        sortedBuckets.forEach((bound, index) => {
          if (value <= bound) {
            entry.bucketCounts[index] = (entry.bucketCounts[index] ?? 0) + 1;
          }
        });
        entry.sum += value;
        entry.count += 1;
      },
      count: (labels) =>
        data.get(seriesKey(name, definition.store.declared, labels))?.count ??
        0,
    };
  }

  /** Prometheus text exposition format (version 0.0.4). */
  public render(): string {
    const lines: string[] = [];
    for (const definition of this.#definitions.values()) {
      const help = definition.help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, " ");
      lines.push(`# HELP ${definition.name} ${help}`);
      lines.push(`# TYPE ${definition.name} ${definition.type}`);
      if (definition.type === "histogram") {
        const buckets = definition.buckets ?? [];
        for (const [key, entry] of definition.histogramData ?? []) {
          const labelPart = key.slice(definition.name.length);
          const inner = labelPart.startsWith("{")
            ? labelPart.slice(1, -1)
            : "";
          buckets.forEach((bound, index) => {
            const labels = inner.length > 0 ? `${inner},le="${bound}"` : `le="${bound}"`;
            lines.push(
              `${definition.name}_bucket{${labels}} ${entry.bucketCounts[index] ?? 0}`,
            );
          });
          const infLabels = inner.length > 0 ? `${inner},le="+Inf"` : `le="+Inf"`;
          lines.push(`${definition.name}_bucket{${infLabels}} ${entry.count}`);
          lines.push(
            inner.length > 0
              ? `${definition.name}_sum{${inner}} ${entry.sum}`
              : `${definition.name}_sum ${entry.sum}`,
          );
          lines.push(
            inner.length > 0
              ? `${definition.name}_count{${inner}} ${entry.count}`
              : `${definition.name}_count ${entry.count}`,
          );
        }
      } else {
        for (const [key, value] of definition.store.values) {
          lines.push(`${key} ${value}`);
        }
      }
    }
    return lines.join("\n") + "\n";
  }
}

/**
 * The standard Wick Room / JARVIS metric set. Every label is a bounded
 * enum: route_class, session_mode, outcome, provider, queue.
 */
export interface WickMetrics {
  readonly registry: MetricsRegistry;
  readonly apiRequests: CounterHandle;
  readonly provisioningJobs: CounterHandle;
  readonly provisioningDurationSeconds: HistogramHandle;
  readonly gpuSessions: GaugeHandle;
  readonly queueDepth: GaugeHandle;
  readonly agentExecutions: CounterHandle;
  readonly unrealCues: CounterHandle;
  readonly orphanWorkers: GaugeHandle;
}

export function createWickMetrics(
  registry: MetricsRegistry = new MetricsRegistry(),
): WickMetrics {
  return {
    registry,
    apiRequests: registry.counter(
      "wick_api_requests_total",
      "JARVIS API requests by route class and outcome",
      ["route_class", "outcome"],
    ),
    provisioningJobs: registry.counter(
      "wick_provisioning_jobs_total",
      "GPU provisioning jobs by session mode and outcome",
      ["session_mode", "outcome"],
    ),
    provisioningDurationSeconds: registry.histogram(
      "wick_provisioning_duration_seconds",
      "GPU provisioning duration in seconds by session mode",
      ["session_mode"],
    ),
    gpuSessions: registry.gauge(
      "wick_gpu_sessions",
      "GPU streaming sessions by mode and lifecycle state",
      ["session_mode", "state"],
    ),
    queueDepth: registry.gauge(
      "wick_queue_depth",
      "Provisioning queue depth by queue",
      ["queue"],
    ),
    agentExecutions: registry.counter(
      "wick_agent_executions_total",
      "Agent execution-graph node executions by outcome",
      ["outcome"],
    ),
    unrealCues: registry.counter(
      "wick_unreal_cues_total",
      "Unreal animation cues by outcome (fired, gated, failed)",
      ["outcome"],
    ),
    orphanWorkers: registry.gauge(
      "wick_orphan_workers",
      "Provider workers with no matching session record, by provider",
      ["provider"],
    ),
  };
}
