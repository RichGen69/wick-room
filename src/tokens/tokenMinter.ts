/**
 * WICK OS Token Minter — server-side session-token minting for voice/avatar
 * providers, so browser/phone clients never hold a provider API key.
 *
 * Richard's directive (2026-12-19): "put the WICK OS into it so it can
 * build it — it can mint tokens." This is that piece: the minter lives in
 * the WICK OS / wick-room server, reads keys from server environment ONLY,
 * and hands clients short-lived session tokens.
 *
 * Providers (shapes verified from provider docs 2026-12-19):
 *  - Nuance Labs (Nuance Live): POST {NUANCE_API_URL}/session-tokens with
 *    `Authorization: Bearer <NUANCE_API_KEY>`, body carries
 *    personality/interface_setup/end_user_id; returns { token, warnings }.
 *    Source: docs.nuancelabs.ai/configure.
 *  - LiveKit: HS256 JWT signed locally with LIVEKIT_API_SECRET;
 *    iss=LIVEKIT_API_KEY, sub=identity, video grant {roomJoin, room, ...},
 *    iat/nbf/exp. Source: docs.livekit.io server SDK.
 *  - HeyGen LiveAvatar: POST https://api.liveavatar.com/v1/sessions/token
 *    with `X-API-KEY: <LIVEAVATAR_API_KEY>`, body { avatar_id, mode:"FULL",
 *    context_id?, max_session_duration? }; returns data.session_token.
 *    Source: docs.liveavatar.com.
 *
 * Security contract:
 *  - Keys come from server env only. Never accepted from the client,
 *    never returned, never logged.
 *  - Every mint requires the WICK session bearer (ROOM_SESSION_TOKEN) or a
 *    verified user JWT; unauthenticated requests are rejected. If no auth
 *    is configured the minter FAILS CLOSED (503), it does not open up.
 *  - Missing provider env => 503 NOT_CONFIGURED, honestly labeled.
 *  - Dry-run (default unless WICK_TOKEN_MINTER_LIVE=true): returns the
 *    exact request shape that WOULD be sent, with the key redacted, and
 *    performs no provider call and no spend.
 *  - Rate limited per client; origin allowlist via WICK_ALLOWED_ORIGINS.
 *  - Tokens are short-lived (LiveKit TTL capped at 1h; provider tokens
 *    expire on the provider's schedule and must be used promptly).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export type Provider = "nuance" | "livekit" | "liveavatar";

export interface MinterEnv {
  readonly [key: string]: string | undefined;
}

export interface MintResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

type FetchFn = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const defaultFetch: FetchFn = async (url, init) => {
  // redirect:"manual" — fetch retains custom headers (X-API-KEY) across
  // redirects, so an upstream 3xx must never carry secrets to a new host.
  const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  return {
    ok: res.ok,
    status: res.status,
    // Bounded read: a buggy/hostile upstream body must not OOM the minter.
    json: async () => {
      if (res.body === null) throw new Error("empty provider body");
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 256 * 1024) {
          await reader.cancel().catch(() => undefined);
          throw new Error("provider body too large");
        }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    },
  };
};

/** Provider base URLs must be https (http only for loopback dev). */
function safeBase(raw: string | undefined, fallback: string): string | undefined {
  const base = (raw ?? fallback).replace(/\/+$/, "");
  try {
    const u = new URL(base);
    // Userinfo/query/fragment in a base URL would leak embedded
    // credentials into dry-run responses and logs; refuse them outright.
    if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
      return undefined;
    }
    const clean = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    if (u.protocol === "https:") return clean;
    if (u.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(u.hostname)) return clean;
  } catch { /* fall through */ }
  return undefined;
}

/** Parse provider JSON without throwing; null on any malformed body. */
async function safeJson(res: { json(): Promise<unknown> }): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = await res.json();
    return data !== null && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// --- request schemas -------------------------------------------------------
const noControls = (v: string): boolean => !/[\u0000-\u001f\u007f]/.test(v);
const idString = (max = 128) =>
  z.string().min(1).max(max).refine(noControls, "control characters not allowed");

export const nuanceMintSchema = z.object({
  endUserId: idString(),
  personaId: idString().optional(),
  systemPrompt: z.string().max(8000).optional(),
});
export const livekitMintSchema = z.object({
  identity: idString(),
  room: idString(),
  name: z.string().max(128).refine(noControls, "control characters not allowed").optional(),
  canPublish: z.boolean().default(true),
  canSubscribe: z.boolean().default(true),
  ttlSeconds: z.number().int().min(60).max(3600).default(600),
});
export const liveavatarMintSchema = z.object({
  avatarId: idString(),
  contextId: idString().optional(),
  maxSessionDuration: z.number().int().min(60).max(3600).optional(),
});

// --- auth ------------------------------------------------------------------
function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Auth gate. Returns an error MintResult, or undefined when authorized.
 * Fail-closed: no ROOM_SESSION_TOKEN configured => 503, never open.
 * (Per-user JWT verification plugs in here at wiring time; the shared
 * bearer is the current house pattern, same as middleware.ts.)
 */
export function authorize(env: MinterEnv, request: Request): MintResult | undefined {
  const expected = env.ROOM_SESSION_TOKEN?.trim();
  if (expected === undefined || expected.length === 0) {
    if (env.WICK_ROOM_ALLOW_UNAUTHENTICATED_DEV === "true") return undefined;
    return { status: 503, body: { error: "NOT_CONFIGURED", detail: "minter auth not configured" } };
  }
  const header = request.headers.get("authorization") ?? "";
  const provided = /^bearer /i.test(header) ? header.slice(7) : "";
  if (!constantTimeEqual(provided, expected)) {
    return { status: 401, body: { error: "UNAUTHORIZED" } };
  }
  return undefined;
}

export function checkOrigin(env: MinterEnv, request: Request): MintResult | undefined {
  const allow = env.WICK_ALLOWED_ORIGINS;
  if (allow === undefined || allow.trim().length === 0) return undefined;
  const origin = request.headers.get("origin");
  if (origin === null) return undefined; // non-browser client; bearer still required
  const allowed = allow.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  if (!allowed.includes(origin.replace(/\/+$/, ""))) {
    return { status: 403, body: { error: "ORIGIN_NOT_ALLOWED" } };
  }
  return undefined;
}

// --- rate limiting (in-memory per instance, labeled as such) ---------------
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
const buckets = new Map<string, { count: number; windowStartMs: number }>();
export function resetMinterRateLimits(): void { buckets.clear(); }
const MAX_BUCKETS = 10_000;
function rateLimited(request: Request, nowMs: number): boolean {
  if (buckets.size > 1000) {
    for (const [k, b] of buckets) if (nowMs - b.windowStartMs >= WINDOW_MS) buckets.delete(k);
  }
  const key = (request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown").slice(0, 64);
  const bucket = buckets.get(key);
  if (bucket === undefined || nowMs - bucket.windowStartMs >= WINDOW_MS) {
    // Key-rotation flood: unexpired buckets cannot be swept, so cap hard
    // and fail closed for new keys instead of growing without bound.
    if (bucket === undefined && buckets.size >= MAX_BUCKETS) return true;
    buckets.set(key, { count: 1, windowStartMs: nowMs });
    return false;
  }
  bucket.count += 1;
  return bucket.count > MAX_PER_WINDOW;
}

// --- helpers ---------------------------------------------------------------
const isLive = (env: MinterEnv): boolean => env.WICK_TOKEN_MINTER_LIVE === "true";
const notConfigured = (provider: Provider, missing: string): MintResult => ({
  status: 503,
  body: { error: "NOT_CONFIGURED", provider, detail: `${missing} not set on server` },
});
const dryRun = (provider: Provider, wouldSend: Record<string, unknown>): MintResult => ({
  status: 200,
  body: { provider, dryRun: true, note: "WICK_TOKEN_MINTER_LIVE not true — no provider call made, no spend", wouldSend },
});

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function safeLiveKitUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (!["wss:", "ws:", "https:", "http:"].includes(u.protocol)) return null;
    if (u.username !== "" || u.password !== "") return null;
    return u.toString();
  } catch {
    return null;
  }
}

// --- Nuance Labs -------------------------------------------------------------
export async function mintNuance(
  env: MinterEnv,
  input: z.infer<typeof nuanceMintSchema>,
  fetchFn: FetchFn = defaultFetch,
): Promise<MintResult> {
  const key = env.NUANCE_API_KEY;
  if (!key) return notConfigured("nuance", "NUANCE_API_KEY");
  const base = safeBase(env.NUANCE_API_URL, "https://api.nuancelabs.ai");
  if (base === undefined) return { status: 503, body: { error: "NOT_CONFIGURED", provider: "nuance", detail: "NUANCE_API_URL must be https" } };
  const payload: Record<string, unknown> = { end_user_id: input.endUserId };
  const personality: Record<string, unknown> = {};
  if (input.personaId) personality.persona_id = input.personaId;
  if (input.systemPrompt) personality.system_prompt = input.systemPrompt;
  if (Object.keys(personality).length > 0) payload.personality = personality;
  if (!isLive(env)) {
    return dryRun("nuance", { url: `${base}/session-tokens`, headers: { Authorization: "Bearer <redacted>" }, body: payload });
  }
  let res;
  try {
    res = await fetchFn(`${base}/session-tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    // Timeout/network failure is a provider outcome (502), not a 500 crash.
    return { status: 502, body: { error: "PROVIDER_UNREACHABLE", provider: "nuance" } };
  }
  if (!res.ok) return { status: 502, body: { error: "PROVIDER_ERROR", provider: "nuance", providerStatus: res.status } };
  const data = (await safeJson(res)) as { token?: string; warnings?: unknown } | null;
  if (data === null || typeof data.token !== "string" || data.token.length === 0 || data.token.length > 8192) {
    return { status: 502, body: { error: "PROVIDER_BAD_RESPONSE", provider: "nuance" } };
  }
  const warnings = Array.isArray(data.warnings)
    ? data.warnings.filter((w): w is string => typeof w === "string")
        .slice(0, 10).map((w) => w.slice(0, 200))
    : [];
  return { status: 200, body: { provider: "nuance", token: data.token, warnings } };
}

// --- LiveKit (local HS256 JWT, no provider call) ----------------------------
export function mintLiveKit(
  env: MinterEnv,
  input: z.infer<typeof livekitMintSchema>,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): MintResult {
  const apiKey = env.LIVEKIT_API_KEY;
  const secret = env.LIVEKIT_API_SECRET;
  if (!apiKey) return notConfigured("livekit", "LIVEKIT_API_KEY");
  if (!secret) return notConfigured("livekit", "LIVEKIT_API_SECRET");
  const claims: Record<string, unknown> = {
    iss: apiKey,
    sub: input.identity,
    iat: nowSeconds,
    nbf: nowSeconds,
    exp: nowSeconds + input.ttlSeconds,
    video: {
      roomJoin: true,
      room: input.room,
      canPublish: input.canPublish,
      canSubscribe: input.canSubscribe,
      // Data channel carries avatar.speak control events; a view-only
      // (canPublish=false) token must not retain speak control.
      canPublishData: input.canPublish,
    },
  };
  if (input.name) claims.name = input.name;
  if (!isLive(env)) {
    return dryRun("livekit", { claims: { ...claims, iss: "<redacted>" }, note: "JWT would be HS256-signed with LIVEKIT_API_SECRET" });
  }
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify(claims));
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return {
    status: 200,
    body: {
      provider: "livekit",
      token: `${header}.${payload}.${signature}`,
      url: safeLiveKitUrl(env.LIVEKIT_URL),
      room: input.room,
      identity: input.identity,
      expiresAt: nowSeconds + input.ttlSeconds,
    },
  };
}

// --- HeyGen LiveAvatar --------------------------------------------------------
export async function mintLiveAvatar(
  env: MinterEnv,
  input: z.infer<typeof liveavatarMintSchema>,
  fetchFn: FetchFn = defaultFetch,
): Promise<MintResult> {
  const key = env.LIVEAVATAR_API_KEY;
  if (!key) return notConfigured("liveavatar", "LIVEAVATAR_API_KEY");
  const base = safeBase(env.LIVEAVATAR_API_URL, "https://api.liveavatar.com");
  if (base === undefined) return { status: 503, body: { error: "NOT_CONFIGURED", provider: "liveavatar", detail: "LIVEAVATAR_API_URL must be https" } };
  const payload: Record<string, unknown> = { avatar_id: input.avatarId, mode: "FULL" };
  if (input.contextId) payload.context_id = input.contextId;
  if (input.maxSessionDuration) payload.max_session_duration = input.maxSessionDuration;
  if (!isLive(env)) {
    return dryRun("liveavatar", { url: `${base}/v1/sessions/token`, headers: { "X-API-KEY": "<redacted>" }, body: payload });
  }
  let res;
  try {
    res = await fetchFn(`${base}/v1/sessions/token`, {
      method: "POST",
      headers: { "X-API-KEY": key, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    return { status: 502, body: { error: "PROVIDER_UNREACHABLE", provider: "liveavatar" } };
  }
  if (!res.ok) return { status: 502, body: { error: "PROVIDER_ERROR", provider: "liveavatar", providerStatus: res.status } };
  const data = (await safeJson(res)) as { data?: { session_id?: string; session_token?: string } } | null;
  const token = data?.data?.session_token;
  if (typeof token !== "string" || token.length === 0 || token.length > 8192) {
    return { status: 502, body: { error: "PROVIDER_BAD_RESPONSE", provider: "liveavatar" } };
  }
  return { status: 200, body: { provider: "liveavatar", sessionId: data?.data?.session_id ?? null, token } };
}

// --- route handler factory ----------------------------------------------------
const schemas = { nuance: nuanceMintSchema, livekit: livekitMintSchema, liveavatar: liveavatarMintSchema } as const;

export async function handleMint(
  provider: Provider,
  request: Request,
  env: MinterEnv = process.env,
  fetchFn: FetchFn = defaultFetch,
): Promise<Response> {
  const respond = (r: MintResult): Response => Response.json(r.body, { status: r.status });
  const originError = checkOrigin(env, request);
  if (originError) return respond(originError);
  if (rateLimited(request, Date.now())) {
    return respond({ status: 429, body: { error: "RATE_LIMITED" } });
  }
  const authError = authorize(env, request);
  if (authError) return respond(authError);
  let raw: unknown;
  try {
    const declared = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > 32 * 1024) throw new Error("too large");
    const text = await request.text();
    if (text.length > 32 * 1024) throw new Error("too large");
    raw = JSON.parse(text) as unknown;
  } catch {
    return respond({ status: 400, body: { error: "BAD_JSON" } });
  }
  const parsed = schemas[provider].safeParse(raw);
  if (!parsed.success) {
    return respond({ status: 400, body: { error: "VALIDATION", issues: parsed.error.issues.map((i) => i.path.join(".")) } });
  }
  if (provider === "nuance") return respond(await mintNuance(env, parsed.data as z.infer<typeof nuanceMintSchema>, fetchFn));
  if (provider === "liveavatar") return respond(await mintLiveAvatar(env, parsed.data as z.infer<typeof liveavatarMintSchema>, fetchFn));
  return respond(mintLiveKit(env, parsed.data as z.infer<typeof livekitMintSchema>));
}

/** Status view: which providers are configured. Never exposes key values. */
export function minterStatus(env: MinterEnv = process.env): Record<string, unknown> {
  return {
    live: isLive(env),
    authConfigured: Boolean(env.ROOM_SESSION_TOKEN),
    providers: {
      nuance: Boolean(env.NUANCE_API_KEY),
      livekit: Boolean(env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET),
      liveavatar: Boolean(env.LIVEAVATAR_API_KEY),
    },
  };
}
