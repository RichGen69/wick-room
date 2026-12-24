import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, test } from "node:test";
import {
  AuthService, InMemoryUserStore, resolveAuthSecret, verifyJwt, verifyPassword,
} from "../src/auth/auth";
import { middleware, resetRateLimits } from "../src/middleware";
import { errorResponse, readJson, resetAppContext } from "../src/server/appContext";
import {
  CharacterService, InMemoryCharacterStore, characterInputSchema, seedRoster,
} from "../src/characters/characters";
import { mintLiveKit, mintNuance } from "../src/tokens/tokenMinter";
import { enforceContainment, sanitizeExternalInput } from "../src/core/containmentKernel";
import { processTurn, DEFAULT_BOND, type CharacterState } from "../src/core/roomSeamlessOrchestrator";
import { InMemoryRoomPersistenceAdapter } from "../src/app/api/room/turn/route";
import { loadOrchestrationConfig } from "../src/orchestration/config";
import { allocateSlots, planSession } from "../src/orchestration/sessionModes";
import { InMemoryProvisioningQueue, deterministicJobId } from "../src/orchestration/provisioningQueue";
import { WorkerRegistry } from "../src/orchestration/workerRegistry";
import { SessionOrchestrator } from "../src/orchestration/sessionOrchestrator";
import { MetricsRegistry } from "../src/observability/metrics";
import { renderPrometheusScrapeConfig } from "../src/observability/scrapeConfig";
import { planExecution, CycleError } from "../src/orchestration/executionGraph";
import { CueLedger, DryRunCueDispatcher } from "../src/orchestration/animationCues";
import { RoomUnifiedStageController } from "../src/render/roomUnifiedStageController";
import { getPs2Status } from "../src/ps2/ps2";
import { POST as register } from "../src/app/api/auth/register/route";
import { POST as createSession } from "../src/app/api/sessions/route";
import { DELETE as deleteCharacter } from "../src/app/api/characters/[id]/route";

const b64url = (s: string): string => Buffer.from(s).toString("base64url");

describe("round2 auth", () => {
  test("verifyJwt: null header/claims are malformed, never throw", () => {
    assert.equal(verifyJwt(`${b64url("null")}.${b64url("{}")}.x`, "s").ok, false);
    assert.equal(verifyJwt(`${b64url('{"alg":"HS256"}')}.${b64url("null")}.x`, "s").ok, false);
    assert.equal(verifyJwt("a".repeat(9000), "s").ok, false);
  });

  test("verifyJwt: signed token with string exp / missing sub rejected", () => {
    const secret = "test-secret-0123456789";
    const head = b64url('{"alg":"HS256","typ":"JWT"}');
    const body = b64url(JSON.stringify({ email: "a@b.c", iat: 1, exp: "9999999999" }));
    const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
    assert.equal(verifyJwt(`${head}.${body}.${sig}`, secret).ok, false);
  });

  test("verifyPassword: hostile stored params fail closed fast", () => {
    assert.equal(verifyPassword("pw", "scrypt$1073741824$8$1$c2FsdHNhbHQ=$aGFzaGhhc2hoYXNoaGFzaA=="), false);
    assert.equal(verifyPassword("pw", "scrypt$abc$8$1$c2FsdHNhbHQ=$aGFzaA=="), false);
    assert.equal(verifyPassword("pw", "scrypt$16384$8$1$$"), false);
    assert.equal(verifyPassword("pw", "garbage"), false);
  });

  test("register race: exactly one account wins, loser gets 409", async () => {
    const svc = new AuthService(new InMemoryUserStore(),
      { secret: "test-secret-0123456789", source: "env" });
    const results = await Promise.allSettled([
      svc.register("race@example.com", "password-one-123"),
      svc.register("race@example.com", "password-two-123"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.equal((loser.reason as { status: number }).status, 409);
  });

  test("dev secret pasted into production env still fails closed", () => {
    assert.throws(() => resolveAuthSecret({
      NODE_ENV: "production",
      JWT_SECRET: "wick-dev-only-secret-DO-NOT-USE-IN-PRODUCTION",
    }));
  });

  test("middleware: /api/room exact path gated, bearer case-insensitive", () => {
    resetRateLimits();
    process.env["ROOM_SESSION_TOKEN"] = "room-token-0123456789";
    try {
      const noAuth = middleware(new Request("http://t/api/room"));
      assert.equal(noAuth?.status, 401);
      const ok = middleware(new Request("http://t/api/room/turn", {
        headers: { authorization: "bearer room-token-0123456789" },
      }));
      assert.equal(ok, undefined);
    } finally {
      delete process.env["ROOM_SESSION_TOKEN"];
      resetRateLimits();
    }
  });

  test("errorResponse never echoes internal detail; readJson is bounded", async () => {
    const res = errorResponse(new Error("boom at /home/secret/path key=abc"));
    const body = await res.text();
    assert.equal(res.status, 500);
    assert.ok(!body.includes("secret"));
    const big = new Request("http://t/x", { method: "POST", body: "x".repeat(70_000) });
    assert.equal(await readJson(big), undefined);
    const small = new Request("http://t/x", { method: "POST", body: '{"a":1}' });
    assert.deepEqual(await readJson(small), { a: 1 });
  });
});

describe("round2 characters + sessions", () => {
  test("ownership: seeded roster immutable via API, other owner refused", async () => {
    const store = new InMemoryCharacterStore();
    await seedRoster(store);
    const svc = new CharacterService(store);
    await assert.rejects(svc.remove("freddy", "user-a"), /another owner|seeded/);
    await assert.rejects(svc.update("freddy", { name: "Hacked" }, "user-a"), /another owner|seeded/);
    await svc.create(
      { id: "mine", name: "Mine", tagline: "", thumbnail: "", defaultMode: "single" },
      "user-a");
    await assert.rejects(svc.update("mine", { name: "Stolen" }, "user-b"), /another owner/);
    await svc.update("mine", { name: "Mine 2" }, "user-a");
    await svc.remove("mine", "user-a");
    await assert.rejects(svc.update("mine", { name: "Zombie" }, "user-a"), /unknown character/);
  });

  test("thumbnail schema rejects javascript:/data:/protocol-relative", () => {
    const base = { id: "x1", name: "X" };
    assert.equal(characterInputSchema.safeParse({ ...base, thumbnail: "javascript:alert(1)" }).success, false);
    assert.equal(characterInputSchema.safeParse({ ...base, thumbnail: "//evil.example/x.png" }).success, false);
    assert.equal(characterInputSchema.safeParse({ ...base, thumbnail: "/assets/x.png" }).success, true);
    assert.equal(characterInputSchema.safeParse({ ...base, thumbnail: "https://cdn.example/x.png" }).success, true);
  });

  test("routes: seeded delete 403; per-user session cap 429", async () => {
    resetAppContext();
    const reg = await register(new Request("http://t/api/auth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "cap@example.com", password: "password-12345" }),
    }));
    assert.equal(reg.status, 201);
    const { token } = await reg.json() as { token: string };
    const del = await deleteCharacter(
      new Request("http://t/api/characters/freddy", {
        method: "DELETE", headers: { authorization: `Bearer ${token}` },
      }),
      { params: { id: "freddy" } });
    assert.equal(del.status, 403);
    for (let i = 0; i < 8; i += 1) {
      const res = await createSession(new Request("http://t/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "single" }),
      }));
      assert.equal(res.status, 201, `session ${i}`);
    }
    const ninth = await createSession(new Request("http://t/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ mode: "single" }),
    }));
    assert.equal(ninth.status, 429);
    resetAppContext();
  });
});

describe("round2 token minter", () => {
  test("provider base URL with userinfo refused", async () => {
    const res = await mintNuance(
      { NUANCE_API_KEY: "fake", NUANCE_API_URL: "https://user:pass@api.example.com" },
      { endUserId: "u1" });
    assert.equal(res.status, 503);
  });

  test("provider fetch failure is 502 PROVIDER_UNREACHABLE, not a throw", async () => {
    const res = await mintNuance(
      { NUANCE_API_KEY: "fake", WICK_TOKEN_MINTER_LIVE: "true" },
      { endUserId: "u1" },
      async () => { throw new Error("socket hang up"); });
    assert.equal(res.status, 502);
    assert.equal(res.body["error"], "PROVIDER_UNREACHABLE");
  });

  test("livekit view-only token cannot publish data", () => {
    const res = mintLiveKit(
      { LIVEKIT_API_KEY: "key", LIVEKIT_API_SECRET: "secret", WICK_TOKEN_MINTER_LIVE: "true" },
      { identity: "viewer", room: "room1", canPublish: false, canSubscribe: true, ttlSeconds: 600 });
    assert.equal(res.status, 200);
    const payload = JSON.parse(
      Buffer.from(String(res.body["token"]).split(".")[1] as string, "base64url").toString());
    assert.equal(payload.video.canPublish, false);
    assert.equal(payload.video.canPublishData, false);
  });
});

describe("round2 containment + turn state", () => {
  test("unicode bypasses blocked: curly apostrophe, zero-width, fullwidth", () => {
    assert.equal(enforceContainment("I\u2019m leaving").status, "blocked");
    assert.equal(enforceContainment("esc\u200bape the room now").status, "blocked");
    assert.equal(enforceContainment("walk out the door and never come back").status, "blocked");
    const clean = sanitizeExternalInput("\uff1cscript\uff1ealert(1)\uff1c/script\uff1ehello");
    assert.ok(!clean.clean.includes("alert"));
  });

  test("skill named constructor does not corrupt XP; lessons capped", () => {
    const state: CharacterState = {
      characterKey: "k", name: "K", bond: DEFAULT_BOND, skills: {},
      lessons: Array.from({ length: 200 }, (_, i) => `lesson ${i}`),
    };
    const r = processTurn(state, { userText: "learn constructor. remember: the sky is blue" });
    assert.equal(r.skillUpdates[0]?.totalXp, 5);
    assert.equal(typeof r.skillUpdates[0]?.totalXp, "number");
    assert.ok(r.nextState.lessons.length <= 200);
  });

  test("room state key cannot collide across accounts", async () => {
    const adapter = new InMemoryRoomPersistenceAdapter();
    const a = await adapter.loadState("a:b", "c", "First");
    const b = await adapter.loadState("a", "b:c", "Second");
    assert.equal(a.name, "First");
    assert.equal(b.name, "Second");
  });
});

describe("round2 orchestration", () => {
  test("config: strict ints, host validation, fleet caps", () => {
    assert.throws(() => loadOrchestrationConfig({ WICK_BASELINE_WORKERS: "4abc" }));
    assert.throws(() => loadOrchestrationConfig({ WICK_BASELINE_WORKERS: "9999" }));
    assert.throws(() => loadOrchestrationConfig({ JARVIS_API_HOST: 'x"\nfoo: bar' }));
    assert.throws(() => loadOrchestrationConfig({ JARVIS_API_PORT: "8080abc" }));
  });

  test("plan caps + duplicate worker capacity not double-counted", () => {
    assert.throws(() => planSession("high_performance", { streams: 10_000 }));
    assert.throws(() => planSession("quadruple", { gpusPerStream: 10_000 }));
    const worker = { workerId: "w1", totalGpus: 1, usedGpus: 0, baseline: true };
    const alloc = allocateSlots(planSession("dual"), [worker, worker]);
    assert.equal(alloc.assignments.length, 1);
    assert.equal(alloc.overflowSlots.length, 1);
  });

  test("queue: job id encoding, failed job revives, filter isolation", async () => {
    assert.ok(deterministicJobId(
      { sessionId: "a:b", mode: "single", slotIndex: 0, gpus: 1 }).includes("%3A"));
    const q = new InMemoryProvisioningQueue({ maxAttempts: 1 });
    const payload = { sessionId: "s1", mode: "single" as const, slotIndex: 0, gpus: 1 };
    q.enqueue(payload);
    q.enqueue({ ...payload, sessionId: "s2" });
    await q.processDue(async () => { throw new Error("nope"); },
      (job) => job.payload.sessionId === "s1");
    assert.equal(q.depth(), 1); // s2 untouched, s1 failed
    const revived = q.enqueue(payload);
    assert.equal(revived.deduplicated, false);
    assert.equal(revived.job.state, "queued");
    await q.processDue(async () => "worker-1",
      (job) => job.payload.sessionId === "s1");
    assert.equal(q.get(revived.job.id)?.state, "completed");
  });

  test("registry: destroyed worker cannot be re-attached", () => {
    const reg = new WorkerRegistry();
    const worker = { workerId: "w1", provider: "runpod" as const, gpus: 1, createdAtMs: 0, dryRun: true };
    reg.recordProviderWorker(worker, "job1");
    reg.markDestroyed("w1");
    assert.throws(() => reg.attachToSession("w1", "s1"), /destroyed/);
  });

  test("orchestrator: concurrent same-id shares one allocation; double end ok", async () => {
    const orch = new SessionOrchestrator({ config: loadOrchestrationConfig({}) });
    const [h1, h2] = await Promise.all([
      orch.requestSession({ sessionId: "dup", mode: "single" }),
      orch.requestSession({ sessionId: "dup", mode: "single" }),
    ]);
    assert.equal(h1, h2);
    assert.equal(orch.fleet().reduce((n, w) => n + w.usedGpus, 0), 1);
    await Promise.all([orch.endSession("dup"), orch.endSession("dup")]);
    assert.equal(orch.session("dup"), undefined);
    assert.equal(orch.fleet().reduce((n, w) => n + w.usedGpus, 0), 0);
  });

  test("orchestrator: provisioning failure releases capacity, no leaked workers", async () => {
    const config = { ...loadOrchestrationConfig({}), baselineWorkerCount: 1, baselineWorkerGpus: 1 };
    const orch = new SessionOrchestrator({
      config,
      provider: {
        provider: "runpod", dryRun: true,
        createWorker: async () => { throw new Error("provider down"); },
        listWorkers: async () => [],
        destroyWorker: async () => undefined,
      },
    });
    await assert.rejects(
      orch.requestSession({ sessionId: "fail1", mode: "quadruple" }),
      /provisioned 1\/4/);
    const fleet = orch.fleet();
    assert.equal(fleet.length, 1);
    assert.equal(fleet[0]?.usedGpus, 0);
    assert.equal(orch.session("fail1"), undefined);
  });
});

describe("round2 observability + graph + cues + stage", () => {
  test("metrics: NaN/control-label/duplicate-label/bad buckets rejected", () => {
    const reg = new MetricsRegistry();
    const counter = reg.counter("x_total", "help\ninjected", ["outcome"]);
    assert.throws(() => counter.inc({ outcome: "ok" }, Number.NaN));
    assert.throws(() => counter.inc({ outcome: "a\rb" }));
    assert.throws(() => reg.counter("y_total", "h", ["a", "a"]));
    assert.throws(() => reg.histogram("z_seconds", "h", [], [1, Number.NaN]));
    counter.inc({ outcome: "ok" });
    const rendered = reg.render();
    assert.ok(!rendered.includes("\ninjected"));
    assert.ok(rendered.includes("x_total{outcome=\"ok\"} 1"));
  });

  test("scrape config: YAML injection refused, IPv6 bracketed", () => {
    assert.throws(() => renderPrometheusScrapeConfig(
      { apiHost: 'h"\nfoo: bar', apiPort: 9090 }));
    assert.throws(() => renderPrometheusScrapeConfig(
      { apiHost: "host", apiPort: 9090 }, { jobName: 'x"\nfoo: bar' }));
    assert.throws(() => renderPrometheusScrapeConfig(
      { apiHost: "host", apiPort: 9090 }, { scrapeIntervalSeconds: 0 }));
    const cfg = renderPrometheusScrapeConfig({ apiHost: "::1", apiPort: 9090 });
    assert.ok(cfg.includes("[::1]:9090"));
  });

  test("execution graph: deep chain plans, deep cycle reported (no stack overflow)", () => {
    const chain = Array.from({ length: 5000 }, (_, i) => ({
      id: `n${i}`, dependsOn: i === 0 ? [] : [`n${i - 1}`],
    }));
    assert.equal(planExecution(chain).order.length, 5000);
    const ring = Array.from({ length: 2000 }, (_, i) => ({
      id: `r${i}`, dependsOn: [`r${(i + 1) % 2000}`],
    }));
    assert.throws(() => planExecution(ring), CycleError);
  });

  test("cues: throwing gate recorded as failed; ledger ring bounded, totals exact", async () => {
    const ledger = new CueLedger();
    const dispatcher = new DryRunCueDispatcher({
      ledger, gate: () => { throw new Error("gate boom"); },
    });
    const res = await dispatcher.dispatch(
      { cueId: "c1", sessionId: "s", animation: "wave", atMs: 0 });
    assert.equal(res.outcome, "failed");
    assert.equal(ledger.count("failed"), 1);
    for (let i = 0; i < 1005; i += 1) {
      ledger.record({ cueId: `c${i}`, sessionId: "s", animation: "a", atMs: i }, "fired");
    }
    assert.equal(ledger.records.length, 1000);
    assert.equal(ledger.count("fired"), 1005);
  });

  test("stage: NaN/backwards clock held; throwing bridge isolated", () => {
    let audioCleared = false;
    const controller = new RoomUnifiedStageController({
      bridges: {
        avatar: {
          setExpression: () => undefined, playGesture: () => undefined,
          setSpeechEnergy: () => undefined,
          clearBuffer: () => { throw new Error("avatar down"); },
        },
        soundstage: {
          setRoomTone: () => undefined, setSubBass: () => undefined,
          playSting: () => undefined,
          clearAudioQueue: () => { audioCleared = true; },
        },
      },
    });
    assert.equal(controller.tick(1000).rendered, true);
    assert.equal(controller.tick(Number.NaN).rendered, false);
    assert.equal(controller.tick(500).rendered, false); // backwards: resync
    assert.equal(controller.tick(600).rendered, true);
    controller.interrupt("barge-in");
    assert.equal(audioCleared, true);
  });

  test("ps2: credential-bearing or non-signal URLs treated as unconfigured", () => {
    assert.equal(getPs2Status(
      { PIXEL_STREAMING_SIGNAL_URL: "wss://user:pass@host/signal" }).configured, false);
    assert.equal(getPs2Status(
      { PIXEL_STREAMING_SIGNAL_URL: "javascript:alert(1)" }).configured, false);
    assert.equal(getPs2Status(
      { PIXEL_STREAMING_SIGNAL_URL: "wss://host/signal" }).configured, true);
  });
});
