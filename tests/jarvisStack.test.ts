import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  AuthService, DEV_ONLY_JWT_SECRET, InMemoryUserStore, hashPassword,
  requireAuth, resolveAuthSecret, signJwt, verifyJwt, verifyPassword,
} from "../src/auth/auth";
import {
  CharacterService, InMemoryCharacterStore, seedRoster,
} from "../src/characters/characters";
import { gpusNeeded } from "../src/orchestration/sessionModes";
import { loadOrchestrationConfig } from "../src/orchestration/config";
import { getPs2Status } from "../src/ps2/ps2";
import { resetAppContext } from "../src/server/appContext";
import { GET as healthz } from "../src/app/api/healthz/route";
import { POST as register } from "../src/app/api/auth/register/route";
import { POST as login } from "../src/app/api/auth/login/route";
import { GET as listCharacters } from "../src/app/api/characters/route";
import {
  GET as listSessions, POST as createSession,
} from "../src/app/api/sessions/route";
import { GET as ps2Signal } from "../src/app/api/ps2/signal/route";

const jsonReq = (path: string, body?: unknown, token?: string): Request =>
  new Request(`http://test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("auth core", () => {
  test("scrypt hash verifies, wrong password and tampered hash fail", () => {
    const stored = hashPassword("correct horse battery");
    assert.ok(stored.startsWith("scrypt$"));
    assert.ok(!stored.includes("correct horse"));
    assert.equal(verifyPassword("correct horse battery", stored), true);
    assert.equal(verifyPassword("wrong password", stored), false);
    assert.equal(verifyPassword("correct horse battery", "garbage"), false);
  });

  test("JWT round-trips; tamper, wrong secret, expiry, alg confusion fail", () => {
    const token = signJwt({ sub: "u1", email: "a@b.co" }, "s3cret-s3cret-s3cret");
    const ok = verifyJwt(token, "s3cret-s3cret-s3cret");
    assert.equal(ok.ok, true);
    assert.equal(verifyJwt(token, "other-secret-other").ok, false);
    const [h, b] = token.split(".") as [string, string, string];
    assert.equal(verifyJwt(`${h}.${b}.AAAA`, "s3cret-s3cret-s3cret").ok, false);
    const expired = signJwt({ sub: "u1", email: "a@b.co" },
      "s3cret-s3cret-s3cret", -10);
    const expiredResult = verifyJwt(expired, "s3cret-s3cret-s3cret");
    assert.deepEqual(expiredResult, { ok: false, error: "expired" });
  });

  test("secret resolution: dev dry-run labeled, live fails closed", () => {
    assert.equal(resolveAuthSecret({}).source, "dev_dry_run");
    assert.equal(resolveAuthSecret({}).secret, DEV_ONLY_JWT_SECRET);
    assert.equal(
      resolveAuthSecret({ JWT_SECRET: "x".repeat(32) }).source, "env");
    assert.throws(() => resolveAuthSecret({ NODE_ENV: "production" }));
    assert.throws(() =>
      resolveAuthSecret({ WICK_ORCHESTRATION_MODE: "live" }));
  });

  test("register/login service + guard", async () => {
    const auth = new AuthService(new InMemoryUserStore(),
      { secret: "s3cret-s3cret-s3cret", source: "env" });
    const registered = await auth.register("King@Example.com", "password-123");
    assert.equal(registered.user.email, "king@example.com");
    await assert.rejects(auth.register("king@example.com", "password-123"),
      /already registered/);
    await assert.rejects(auth.login("king@example.com", "nope-nope"),
      /invalid credentials/);
    const loggedIn = await auth.login("king@example.com", "password-123");
    const guard = requireAuth(
      jsonReq("/api/sessions", undefined, loggedIn.token),
      "s3cret-s3cret-s3cret");
    assert.ok("claims" in guard);
    const denied = requireAuth(jsonReq("/api/sessions"), "s3cret-s3cret-s3cret");
    assert.ok("response" in denied && denied.response.status === 401);
  });
});

describe("characters + seed", () => {
  test("seed roster is idempotent and matches bootstrap defaults", async () => {
    const store = new InMemoryCharacterStore();
    assert.deepEqual(await seedRoster(store),
      { inserted: 3, alreadyPresent: 0 });
    assert.deepEqual(await seedRoster(store),
      { inserted: 0, alreadyPresent: 3 });
    const service = new CharacterService(store);
    assert.equal((await service.get("freddy")).defaultMode, "single");
    assert.equal((await service.get("jarvis")).defaultMode, "dual");
    assert.equal((await service.get("room")).defaultMode, "quadruple");
    await service.update("freddy", { tagline: "edited locally" });
    await seedRoster(store);
    assert.equal((await service.get("freddy")).tagline, "edited locally");
  });

  test("CRUD: create, duplicate 409, update, delete, missing 404", async () => {
    const service = new CharacterService(new InMemoryCharacterStore());
    const created = await service.create({
      id: "aquarius", name: "Aquarius", tagline: "", thumbnail: "",
      defaultMode: "dual",
    });
    assert.equal(created.seeded, false);
    await assert.rejects(service.create({
      id: "aquarius", name: "Dup", tagline: "", thumbnail: "",
      defaultMode: "single",
    }), /already exists/);
    assert.equal(
      (await service.update("aquarius", { name: "AQUARIUS" })).name,
      "AQUARIUS");
    await service.remove("aquarius");
    await assert.rejects(service.get("aquarius"), /unknown character/);
  });

  test("gpusNeeded: dual=2, quadruple=4 (never 2)", () => {
    assert.equal(gpusNeeded("single"), 1);
    assert.equal(gpusNeeded("dual"), 2);
    assert.equal(gpusNeeded("quadruple"), 4);
    assert.equal(gpusNeeded("high_performance"), 2);
  });
});

describe("jarvis API routes (dry-run)", () => {
  test("healthz, register/login, characters, auth-gated quadruple session", async () => {
    resetAppContext();
    const health = await (await healthz()).json() as
      { ok: boolean; dryRun: boolean };
    assert.equal(health.ok, true);
    assert.equal(health.dryRun, true);

    const chars = await (await listCharacters()).json() as
      { characters: { id: string }[] };
    assert.deepEqual(chars.characters.map((c) => c.id),
      ["freddy", "jarvis", "room"]);

    // Sessions require auth.
    assert.equal((await createSession(
      jsonReq("/api/sessions", { characterId: "room" }))).status, 401);
    assert.equal((await listSessions(jsonReq("/api/sessions"))).status, 401);

    const registered = await register(jsonReq("/api/auth/register",
      { email: "richard@example.com", password: "password-123" }));
    assert.equal(registered.status, 201);
    const { token } = await registered.json() as { token: string };
    assert.equal((await login(jsonReq("/api/auth/login",
      { email: "richard@example.com", password: "wrong-password" }))).status,
      401);

    const created = await createSession(
      jsonReq("/api/sessions", { characterId: "room" }, token));
    assert.equal(created.status, 201);
    const { session } = await created.json() as { session: {
      mode: string; streamSlots: number; totalGpus: number;
      pixelStreamingConnections: number; state: string; dryRun: boolean;
    } };
    assert.equal(session.mode, "quadruple");
    assert.equal(session.streamSlots, 4);
    assert.equal(session.totalGpus, 4);
    assert.equal(session.pixelStreamingConnections, 4);
    assert.equal(session.state, "streaming");
    assert.equal(session.dryRun, true);
    resetAppContext();
  });

  test("ps2 signal reports dry_run when unconfigured", async () => {
    resetAppContext();
    const status = await (await ps2Signal()).json() as
      { configured: boolean; mode: string; signalUrl: unknown };
    assert.equal(status.configured, false);
    assert.equal(status.mode, "dry_run");
    assert.equal(status.signalUrl, null);
    assert.equal(getPs2Status({}).mode, "dry_run");
    assert.equal(getPs2Status({
      PIXEL_STREAMING_SIGNAL_URL: "wss://ps2.example.com",
    }).mode, "configured");
    resetAppContext();
  });

  test("RUNPOD_DRY_RUN kill switch forces dry-run over live config", () => {
    const config = loadOrchestrationConfig({
      WICK_ORCHESTRATION_MODE: "live",
      RUNPOD_DRY_RUN: "true",
      RUNPOD_API_KEY: "present-but-must-not-matter",
      REDIS_URL: "redis://localhost:6379",
      WICK_ORCHESTRATION_LIVE_APPROVED: "true",
    });
    assert.equal(config.mode, "dry_run");
  });

  test("alerts.yml only references metric names that exist in metrics.ts", () => {
    const alerts = readFileSync("ops/alerts.yml", "utf8");
    const metricsSource = readFileSync("src/observability/metrics.ts", "utf8");
    const referenced = new Set(
      [...alerts.matchAll(/\b(wick_[a-z_]+)\b/g)].map((m) => m[1]));
    assert.ok(referenced.size >= 4);
    for (const name of referenced) {
      assert.ok(metricsSource.includes(`"${name}"`),
        `alerts.yml references unknown metric ${name}`);
    }
    assert.ok(!/\bjarvis_[a-z_]+\s*[{[(]/.test(alerts),
      "no alert expression may reference stale jarvis_* metrics");
  });
});
