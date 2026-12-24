import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  handleMint,
  mintLiveKit,
  mintNuance,
  mintLiveAvatar,
  minterStatus,
  resetMinterRateLimits,
} from "../src/tokens/tokenMinter";

const AUTH = { ROOM_SESSION_TOKEN: "test-session-token" };
const req = (body: unknown, headers: Record<string, string> = {}): Request =>
  new Request("http://localhost/api/tokens/x", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const authed = (body: unknown): Request =>
  req(body, { Authorization: "Bearer test-session-token" });

test("fail-closed: no auth configured => 503", async () => {
  resetMinterRateLimits();
  const res = await handleMint("nuance", authed({ endUserId: "richard" }), {});
  assert.equal(res.status, 503);
});

test("auth rejection: wrong bearer => 401", async () => {
  resetMinterRateLimits();
  const res = await handleMint("nuance", req({ endUserId: "richard" }, { Authorization: "Bearer wrong" }), AUTH);
  assert.equal(res.status, 401);
});

test("fail-closed: provider key absent => 503 NOT_CONFIGURED", async () => {
  resetMinterRateLimits();
  const res = await handleMint("nuance", authed({ endUserId: "richard" }), AUTH);
  assert.equal(res.status, 503);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "NOT_CONFIGURED");
});

test("dry-run default: shape returned, key redacted, no provider call", async () => {
  resetMinterRateLimits();
  let called = false;
  const fetchFn = async () => { called = true; throw new Error("must not call"); };
  const res = await handleMint(
    "nuance",
    authed({ endUserId: "richard", personaId: "freddy" }),
    { ...AUTH, NUANCE_API_KEY: "nk_secret_value" },
    fetchFn as never,
  );
  assert.equal(res.status, 200);
  assert.equal(called, false);
  const text = JSON.stringify(await res.json());
  assert.ok(!text.includes("nk_secret_value"), "key must never appear");
  assert.ok(text.includes("dryRun"));
});

test("nuance live mint: mocked provider, correct shape + bearer", async () => {
  let seenUrl = "";
  let seenAuth = "";
  const fetchFn = async (url: string, init: { headers: Record<string, string> }) => {
    seenUrl = url;
    seenAuth = init.headers.Authorization ?? "";
    return { ok: true, status: 200, json: async () => ({ token: "sess_abc", warnings: [] }) };
  };
  const out = await mintNuance(
    { NUANCE_API_KEY: "nk_test", WICK_TOKEN_MINTER_LIVE: "true" },
    { endUserId: "richard" },
    fetchFn as never,
  );
  assert.equal(out.status, 200);
  assert.equal(out.body.token, "sess_abc");
  assert.equal(seenUrl, "https://api.nuancelabs.ai/session-tokens");
  assert.equal(seenAuth, "Bearer nk_test");
});

test("livekit live mint: HS256 JWT with video grant, verifiable signature", () => {
  const out = mintLiveKit(
    { LIVEKIT_API_KEY: "APItest", LIVEKIT_API_SECRET: "shh-secret", WICK_TOKEN_MINTER_LIVE: "true", LIVEKIT_URL: "wss://example.livekit.cloud" },
    { identity: "richard", room: "council", canPublish: true, canSubscribe: true, ttlSeconds: 600 },
    1_700_000_000,
  );
  assert.equal(out.status, 200);
  const token = out.body.token as string;
  const [header, payload, signature] = token.split(".") as [string, string, string];
  const expected = createHmac("sha256", "shh-secret").update(`${header}.${payload}`).digest("base64url");
  assert.equal(signature, expected);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
    iss: string; sub: string; exp: number; video: { roomJoin: boolean; room: string };
  };
  assert.equal(claims.iss, "APItest");
  assert.equal(claims.sub, "richard");
  assert.equal(claims.exp, 1_700_000_600);
  assert.equal(claims.video.roomJoin, true);
  assert.equal(claims.video.room, "council");
  assert.ok(!token.includes("shh-secret"));
});

test("liveavatar live mint: mocked provider, X-API-KEY header", async () => {
  let seenKey = "";
  const fetchFn = async (_url: string, init: { headers: Record<string, string> }) => {
    seenKey = init.headers["X-API-KEY"] ?? "";
    return { ok: true, status: 200, json: async () => ({ data: { session_id: "s1", session_token: "tok1" } }) };
  };
  const out = await mintLiveAvatar(
    { LIVEAVATAR_API_KEY: "la_test", WICK_TOKEN_MINTER_LIVE: "true" },
    { avatarId: "avatar-1" },
    fetchFn as never,
  );
  assert.equal(out.status, 200);
  assert.equal(out.body.token, "tok1");
  assert.equal(seenKey, "la_test");
});

test("origin allowlist rejects unknown origin", async () => {
  resetMinterRateLimits();
  const res = await handleMint(
    "livekit",
    req({ identity: "r", room: "council" }, { Authorization: "Bearer test-session-token", Origin: "https://evil.example" }),
    { ...AUTH, WICK_ALLOWED_ORIGINS: "https://rich-gang-ai.vercel.app" },
  );
  assert.equal(res.status, 403);
});

test("validation: bad body => 400", async () => {
  resetMinterRateLimits();
  const res = await handleMint("livekit", authed({ identity: "" }), AUTH);
  assert.equal(res.status, 400);
});

test("status exposes booleans only, never key values", () => {
  const status = minterStatus({ NUANCE_API_KEY: "nk_secret_value", ROOM_SESSION_TOKEN: "x" });
  const text = JSON.stringify(status);
  assert.ok(!text.includes("nk_secret_value"));
  assert.equal((status.providers as { nuance: boolean }).nuance, true);
});

test("hardening: non-JSON provider body => 502 PROVIDER_BAD_RESPONSE, no throw", async () => {
  const fetchFn = async () => ({ ok: true, status: 200, json: async () => { throw new Error("not json"); } });
  const out = await mintNuance(
    { NUANCE_API_KEY: "nk_test", WICK_TOKEN_MINTER_LIVE: "true" },
    { endUserId: "richard" },
    fetchFn as never,
  );
  assert.equal(out.status, 502);
  assert.equal(out.body.error, "PROVIDER_BAD_RESPONSE");
});

test("hardening: null provider body => 502, no throw", async () => {
  const fetchFn = async () => ({ ok: true, status: 200, json: async () => null });
  const out = await mintLiveAvatar(
    { LIVEAVATAR_API_KEY: "la_test", WICK_TOKEN_MINTER_LIVE: "true" },
    { avatarId: "avatar-1" },
    fetchFn as never,
  );
  assert.equal(out.status, 502);
  assert.equal(out.body.error, "PROVIDER_BAD_RESPONSE");
});

test("hardening: http provider base URL rejected (no secret downgrade)", async () => {
  const out = await mintNuance(
    { NUANCE_API_KEY: "nk_test", NUANCE_API_URL: "http://evil.example", WICK_TOKEN_MINTER_LIVE: "true" },
    { endUserId: "richard" },
    (async () => { throw new Error("must not be called"); }) as never,
  );
  assert.equal(out.status, 503);
});
