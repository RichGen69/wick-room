import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  FailClosedError,
  loadOrchestrationConfig,
} from "../src/orchestration/config";
import {
  allocateSlots,
  planSession,
} from "../src/orchestration/sessionModes";
import {
  InMemoryJarvisMonitor,
  SessionLifecycle,
  SessionTransitionError,
} from "../src/orchestration/sessionLifecycle";
import {
  InMemoryProvisioningQueue,
  backoffDelayMs,
  deterministicJobId,
} from "../src/orchestration/provisioningQueue";
import {
  DryRunRunPodAdapter,
  WorkerRegistry,
  provisionWithTracking,
} from "../src/orchestration/workerRegistry";
import {
  CycleError,
  DuplicateNodeError,
  UnknownDependencyError,
  planExecution,
} from "../src/orchestration/executionGraph";
import {
  CueLedger,
  DryRunCueDispatcher,
} from "../src/orchestration/animationCues";
import { SessionOrchestrator } from "../src/orchestration/sessionOrchestrator";

describe("session modes (quadruple = four streams)", () => {
  test("quadruple is 4 slots, 4 streams, 4 GPUs — never two", () => {
    const plan = planSession("quadruple");
    assert.equal(plan.streamSlots, 4);
    assert.equal(plan.pixelStreamingConnections, 4);
    assert.equal(plan.gpusPerStream, 1);
    assert.equal(plan.totalGpus, 4);
  });

  test("single is 1 slot / 1 GPU; multi-GPU single is rejected", () => {
    const plan = planSession("single");
    assert.equal(plan.streamSlots, 1);
    assert.equal(plan.totalGpus, 1);
    assert.throws(() => planSession("single", { gpusPerStream: 2 }));
  });

  test("high_performance multi-GPU math", () => {
    const plan = planSession("high_performance", {
      streams: 2,
      gpusPerStream: 4,
    });
    assert.equal(plan.streamSlots, 2);
    assert.equal(plan.totalGpus, 8);
    assert.equal(plan.pixelStreamingConnections, 2);
    assert.throws(() =>
      planSession("high_performance", { gpusPerStream: 1 }),
    );
  });

  test("allocation uses actual capacity, baseline first, overflow reported", () => {
    const plan = planSession("quadruple");
    const result = allocateSlots(plan, [
      { workerId: "autoscale-1", totalGpus: 4, usedGpus: 0, baseline: false },
      { workerId: "baseline-1", totalGpus: 2, usedGpus: 0, baseline: true },
    ]);
    // Baseline (2 GPUs) fills first, remaining 2 slots on autoscale.
    assert.equal(result.assignments.length, 4);
    assert.equal(result.overflowSlots.length, 0);
    assert.equal(
      result.assignments.filter((a) => a.workerId === "baseline-1").length,
      2,
    );

    const tight = allocateSlots(plan, [
      { workerId: "baseline-1", totalGpus: 1, usedGpus: 0, baseline: true },
    ]);
    assert.equal(tight.assignments.length, 1);
    assert.deepEqual(tight.overflowSlots, [1, 2, 3]);
    assert.equal(tight.overflowGpus, 3);
  });
});

describe("execution graph planner", () => {
  test("dependency ordering with parallel waves", () => {
    const plan = planExecution([
      { id: "render", dependsOn: ["scene", "voice"] },
      { id: "scene", dependsOn: ["script"] },
      { id: "voice", dependsOn: ["script"] },
      { id: "script", dependsOn: [] },
    ]);
    assert.deepEqual(plan.order, ["script", "scene", "voice", "render"]);
    assert.deepEqual(plan.waves, [["script"], ["scene", "voice"], ["render"]]);
  });

  test("duplicate node IDs are rejected", () => {
    assert.throws(
      () =>
        planExecution([
          { id: "a", dependsOn: [] },
          { id: "a", dependsOn: [] },
        ]),
      DuplicateNodeError,
    );
  });

  test("unknown dependencies are rejected", () => {
    assert.throws(
      () => planExecution([{ id: "a", dependsOn: ["ghost"] }]),
      UnknownDependencyError,
    );
  });

  test("cycles are detected with the cycle path", () => {
    assert.throws(
      () =>
        planExecution([
          { id: "a", dependsOn: ["c"] },
          { id: "b", dependsOn: ["a"] },
          { id: "c", dependsOn: ["b"] },
        ]),
      (error: unknown) => {
        assert.ok(error instanceof CycleError);
        assert.ok(error.cycle.length >= 3);
        return true;
      },
    );
    // Self-dependency is a cycle too.
    assert.throws(
      () => planExecution([{ id: "a", dependsOn: ["a"] }]),
      CycleError,
    );
  });
});

describe("provisioning queue (idempotent, backoff)", () => {
  test("deterministic job IDs dedupe enqueue", () => {
    const queue = new InMemoryProvisioningQueue({ now: () => 0 });
    const payload = {
      sessionId: "s1",
      mode: "quadruple" as const,
      slotIndex: 2,
      gpus: 1,
    };
    assert.equal(deterministicJobId(payload), deterministicJobId({ ...payload }));
    const first = queue.enqueue(payload);
    const second = queue.enqueue(payload);
    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true);
    assert.equal(first.job.id, second.job.id);
    assert.equal(queue.depth(), 1);
  });

  test("exponential backoff schedule with cap", () => {
    assert.equal(backoffDelayMs(0), 1000);
    assert.equal(backoffDelayMs(1), 2000);
    assert.equal(backoffDelayMs(2), 4000);
    assert.equal(backoffDelayMs(3), 8000);
    assert.equal(backoffDelayMs(20), 60_000);
  });

  test("completed job never provisions twice; failures retry then fail", async () => {
    let now = 0;
    const queue = new InMemoryProvisioningQueue({
      now: () => now,
      maxAttempts: 3,
      baseBackoffMs: 1000,
    });
    queue.enqueue({ sessionId: "s1", mode: "single", slotIndex: 0, gpus: 1 });
    let calls = 0;
    const handler = async (): Promise<string> => {
      calls += 1;
      return "dryrun-worker-1";
    };
    await queue.processDue(handler);
    await queue.processDue(handler);
    assert.equal(calls, 1);

    const failing = new InMemoryProvisioningQueue({
      now: () => now,
      maxAttempts: 2,
      baseBackoffMs: 1000,
    });
    const { job } = failing.enqueue({
      sessionId: "s2",
      mode: "single",
      slotIndex: 0,
      gpus: 1,
    });
    const boom = async (): Promise<string> => {
      throw new Error("provider unavailable (dry-run)");
    };
    await failing.processDue(boom);
    assert.equal(job.state, "queued");
    assert.equal(job.nextAttemptAtMs, 1000);
    now = 1000;
    await failing.processDue(boom);
    assert.equal(job.state, "failed");
    assert.equal(job.attempts, 2);
  });
});

describe("worker registry (orphan-proof)", () => {
  test("failed session update leaves worker tracked, reconciliation flags it", async () => {
    const provider = new DryRunRunPodAdapter({ now: () => 0 });
    const registry = new WorkerRegistry();
    await assert.rejects(
      provisionWithTracking({
        provider,
        registry,
        jobId: "provision:s1:single:slot-0:gpu-1",
        gpus: 1,
        sessionId: "s1",
        onSessionUpdate: async () => {
          throw new Error("database update failed");
        },
      }),
    );
    const records = registry.records();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.state, "provisioned_unattached");
    assert.match(records[0]?.attachError ?? "", /database update failed/);

    const report = registry.reconcile(await provider.listWorkers(), new Set());
    assert.equal(report.orphans.length, 1);
    assert.equal(report.healthy, 0);
  });

  test("attached worker reconciles healthy; unknown provider worker is orphan", async () => {
    const provider = new DryRunRunPodAdapter({ now: () => 0 });
    const registry = new WorkerRegistry();
    const record = await provisionWithTracking({
      provider,
      registry,
      jobId: "job-a",
      gpus: 2,
      sessionId: "s9",
      onSessionUpdate: async () => undefined,
    });
    assert.equal(record.state, "attached");
    assert.equal(record.worker.dryRun, true);

    // A worker created outside the registry (the orphan scenario).
    await provider.createWorker({ gpus: 1, jobId: "job-unknown" });
    const report = registry.reconcile(
      await provider.listWorkers(),
      new Set(["s9"]),
    );
    assert.equal(report.healthy, 1);
    assert.equal(report.orphans.length, 1);
    assert.equal(report.missing.length, 0);
  });

  test("dry-run provider is idempotent by job ID", async () => {
    const provider = new DryRunRunPodAdapter({ now: () => 0 });
    const a = await provider.createWorker({ gpus: 1, jobId: "job-x" });
    const b = await provider.createWorker({ gpus: 1, jobId: "job-x" });
    assert.equal(a.workerId, b.workerId);
    assert.equal((await provider.listWorkers()).length, 1);
  });
});

describe("session lifecycle + JARVIS monitor", () => {
  test("provisioning -> streaming -> draining -> ended, all observed", () => {
    const monitor = new InMemoryJarvisMonitor();
    const lifecycle = new SessionLifecycle({
      sessionId: "s1",
      mode: "quadruple",
      monitor,
      now: () => 42,
    });
    lifecycle.transition("streaming");
    lifecycle.transition("draining");
    lifecycle.transition("ended");
    assert.deepEqual(
      monitor.eventsFor("s1").map((e) => e.to),
      ["provisioning", "streaming", "draining", "ended"],
    );
    assert.throws(() => lifecycle.transition("streaming"), SessionTransitionError);
  });

  test("illegal jumps are rejected", () => {
    const lifecycle = new SessionLifecycle({ sessionId: "s2", mode: "single" });
    assert.throws(() => lifecycle.transition("ended"), SessionTransitionError);
  });
});

describe("animation cues (fired / gated / failed)", () => {
  test("all three outcomes accounted in ledger and metrics hook", async () => {
    const ledger = new CueLedger();
    const outcomes: string[] = [];
    let failNext = false;
    const dispatcher = new DryRunCueDispatcher({
      ledger,
      gate: (cue) => cue.animation !== "blocked-move",
      transport: async () => {
        if (failNext) {
          throw new Error("grpc unavailable (dry-run)");
        }
      },
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    const base = { sessionId: "s1", atMs: 0 };
    assert.equal(
      (await dispatcher.dispatch({ ...base, cueId: "c1", animation: "wave" }))
        .outcome,
      "fired",
    );
    assert.equal(
      (
        await dispatcher.dispatch({
          ...base,
          cueId: "c2",
          animation: "blocked-move",
        })
      ).outcome,
      "gated",
    );
    failNext = true;
    assert.equal(
      (await dispatcher.dispatch({ ...base, cueId: "c3", animation: "jump" }))
        .outcome,
      "failed",
    );
    assert.deepEqual(ledger.summary(), { fired: 1, gated: 1, failed: 1 });
    assert.deepEqual(outcomes, ["fired", "gated", "failed"]);
  });
});

describe("dry-run safety / fail closed", () => {
  test("defaults to dry-run with no env", () => {
    const config = loadOrchestrationConfig({});
    assert.equal(config.mode, "dry_run");
    assert.equal(config.baselineWorkerCount, 1);
  });

  test("live mode without credentials/approval fails closed", () => {
    assert.throws(
      () => loadOrchestrationConfig({ WICK_ORCHESTRATION_MODE: "live" }),
      (error: unknown) => {
        assert.ok(error instanceof FailClosedError);
        assert.ok(error.missing.includes("RUNPOD_API_KEY"));
        assert.ok(error.missing.includes("REDIS_URL"));
        return true;
      },
    );
  });

  test("injecting a real provider into dry-run config is refused", () => {
    const config = loadOrchestrationConfig({});
    const fakeRealProvider = {
      provider: "runpod" as const,
      dryRun: false,
      createWorker: async () => {
        throw new Error("must never be called");
      },
      listWorkers: async () => [],
      destroyWorker: async () => undefined,
    };
    assert.throws(
      () => new SessionOrchestrator({ config, provider: fakeRealProvider }),
      FailClosedError,
    );
  });
});

describe("session orchestrator end-to-end (dry-run)", () => {
  test("quadruple session: 4 slots placed, overflow provisioned, streaming", async () => {
    const monitor = new InMemoryJarvisMonitor();
    const orchestrator = new SessionOrchestrator({
      config: loadOrchestrationConfig({
        WICK_BASELINE_WORKER_GPUS: "2",
      }),
      monitor,
      now: () => 1000,
    });
    assert.equal(orchestrator.dryRun, true);

    const handle = await orchestrator.requestSession({
      sessionId: "quad-1",
      mode: "quadruple",
    });
    assert.equal(handle.plan.streamSlots, 4);
    assert.equal(handle.slotWorkers.length, 4);
    assert.equal(handle.lifecycle.state, "streaming");
    // 2 slots on the baseline worker, 2 on autoscaled dry-run workers.
    assert.equal(
      handle.slotWorkers.filter((s) => s.workerId.startsWith("baseline")).length,
      2,
    );
    assert.equal(
      handle.slotWorkers.filter((s) => s.workerId.startsWith("dryrun")).length,
      2,
    );

    // Idempotent re-request: same handle, no double provisioning.
    const again = await orchestrator.requestSession({
      sessionId: "quad-1",
      mode: "quadruple",
    });
    assert.equal(again, handle);
    assert.equal(orchestrator.registry.records().length, 2);

    const report = await orchestrator.reconcile();
    assert.equal(report.orphans.length, 0);
    assert.equal(report.healthy, 2);

    await orchestrator.endSession("quad-1");
    assert.equal(handle.lifecycle.state, "ended");
    // Autoscaled workers destroyed; baseline remains.
    assert.deepEqual(
      orchestrator.fleet().map((w) => w.workerId),
      ["baseline-worker-1"],
    );
    assert.deepEqual(
      monitor.eventsFor("quad-1").map((e) => e.to),
      ["provisioning", "streaming", "draining", "ended"],
    );
  });

  test("high_performance session provisions multi-GPU slots", async () => {
    const orchestrator = new SessionOrchestrator({
      config: loadOrchestrationConfig({ WICK_BASELINE_WORKER_GPUS: "4" }),
      now: () => 0,
    });
    const handle = await orchestrator.requestSession({
      sessionId: "hp-1",
      mode: "high_performance",
      streams: 2,
      gpusPerStream: 4,
    });
    assert.equal(handle.plan.totalGpus, 8);
    assert.equal(handle.slotWorkers.length, 2);
    assert.equal(handle.lifecycle.state, "streaming");
  });
});
