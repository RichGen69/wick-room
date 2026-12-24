/**
 * Auth core — register/login, salted scrypt password hashing, HS256 JWT
 * issue/verify, route-guard logic. Built on node:crypto only (no new
 * dependencies). Storage is behind UserStore; the in-memory adapter is
 * the dry-run/dev store (accounts vanish on restart — labeled as such).
 * A real DB adapter (Mongo/Postgres) implements the same interface.
 *
 * Secret handling: JWT_SECRET from env. In dry-run/dev only, a clearly
 * labeled dev secret is used so the flow is demonstrable locally; in
 * live mode or production a missing secret FAILS CLOSED.
 */
import {
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  /** scrypt$N$r$p$saltB64$hashB64 — never a plaintext password. */
  readonly passwordHash: string;
  readonly createdAt: string;
}

export interface UserStore {
  findByEmail(email: string): Promise<UserRecord | undefined>;
  findById(id: string): Promise<UserRecord | undefined>;
  insert(user: UserRecord): Promise<void>;
}

/** In-memory dev store bound: register floods must not grow it forever. */
export const MAX_IN_MEMORY_USERS = 10_000;

export class InMemoryUserStore implements UserStore {
  readonly #byEmail = new Map<string, UserRecord>();
  readonly #byId = new Map<string, UserRecord>();
  public async findByEmail(email: string): Promise<UserRecord | undefined> {
    return this.#byEmail.get(email.toLowerCase());
  }
  public async findById(id: string): Promise<UserRecord | undefined> {
    return this.#byId.get(id);
  }
  public async insert(user: UserRecord): Promise<void> {
    const key = user.email.toLowerCase();
    // Atomic in-process (no await between check and set): a concurrent
    // register race can no longer overwrite the first account's password.
    if (this.#byEmail.has(key)) {
      throw new AuthError("email already registered", 409, "email_taken");
    }
    if (this.#byEmail.size >= MAX_IN_MEMORY_USERS) {
      throw new AuthError("registration closed (dev store full)", 503, "store_full");
    }
    this.#byEmail.set(key, user);
    this.#byId.set(user.id, user);
  }
}

// --- Password hashing (scrypt) -------------------------------------------
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P,
  });
  return ["scrypt", SCRYPT_N, SCRYPT_R, SCRYPT_P,
    salt.toString("base64"), hash.toString("base64")].join("$");
}

export function verifyPassword(password: string, stored: string): boolean {
  // Stored params are data, not truth: a corrupt/hostile row with huge
  // scrypt params must not turn login into a CPU/memory DoS, and bad
  // params must fail closed (false), never throw a 500.
  try {
    if (typeof stored !== "string" || stored.length > 512) return false;
    const parts = stored.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const [, nRaw, rRaw, pRaw, saltB64, hashB64] = parts as
      [string, string, string, string, string, string];
    const N = Number(nRaw), r = Number(rRaw), p = Number(pRaw);
    if (!Number.isInteger(N) || N < 1024 || N > 1_048_576 || (N & (N - 1)) !== 0) return false;
    if (!Number.isInteger(r) || r < 1 || r > 32) return false;
    if (!Number.isInteger(p) || p < 1 || p > 16) return false;
    if (N * r > 2_097_152) return false; // ~256MiB scrypt working set cap
    const salt = Buffer.from(saltB64, "base64");
    const expected = Buffer.from(hashB64, "base64");
    if (salt.length < 8 || salt.length > 64) return false;
    if (expected.length < 16 || expected.length > 128) return false;
    const actual = scryptSync(password, salt, expected.length,
      { N, r, p, maxmem: 256 * 1024 * 1024 });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// --- JWT HS256 ------------------------------------------------------------
export interface JwtClaims {
  readonly sub: string;
  readonly email: string;
  readonly iat: number;
  readonly exp: number;
}

const b64url = (buf: Buffer): string =>
  buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_")
    .replaceAll("=", "");
const fromB64url = (s: string): Buffer =>
  Buffer.from(s.replaceAll("-", "+").replaceAll("_", "/"), "base64");

export function signJwt(
  claims: Omit<JwtClaims, "iat" | "exp">,
  secret: string,
  ttlSeconds = 3600,
  nowMs = Date.now(),
): string {
  if (!claims.sub || !claims.email) throw new Error("JWT claims sub/email required");
  // Upper bound stops accidental immortal tokens; negative ttl is allowed
  // (minting an already-expired token is a legitimate test/dev need).
  if (!Number.isFinite(ttlSeconds) || ttlSeconds === 0 ||
      ttlSeconds < -86_400 || ttlSeconds > 86_400) {
    throw new Error("JWT ttlSeconds must be in -86400..86400, nonzero");
  }
  const iat = Math.floor(nowMs / 1000);
  const payload: JwtClaims = { ...claims, iat, exp: iat + ttlSeconds };
  const head = b64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  const sig = b64url(createHmac("sha256", secret).update(`${head}.${body}`).digest());
  return `${head}.${body}.${sig}`;
}

export type JwtResult =
  | { ok: true; claims: JwtClaims }
  | { ok: false; error: "malformed" | "bad_signature" | "expired" | "bad_alg" };

export function verifyJwt(token: string, secret: string, nowMs = Date.now()): JwtResult {
  if (typeof token !== "string" || token.length === 0 || token.length > 8192) {
    return { ok: false, error: "malformed" };
  }
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, error: "malformed" };
  const [head, body, sig] = parts as [string, string, string];
  let header: { alg?: unknown };
  let claims: JwtClaims;
  try {
    header = JSON.parse(fromB64url(head).toString("utf8")) as { alg?: unknown };
    claims = JSON.parse(fromB64url(body).toString("utf8")) as JwtClaims;
  } catch {
    return { ok: false, error: "malformed" };
  }
  // JSON "null"/arrays/primitives parse fine but are not JWT objects;
  // dereferencing them used to throw an uncaught 500 on unauthenticated input.
  const isObj = (v: unknown): boolean =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObj(header) || !isObj(claims)) return { ok: false, error: "malformed" };
  if (header.alg !== "HS256") return { ok: false, error: "bad_alg" };
  const expected = createHmac("sha256", secret).update(`${head}.${body}`).digest();
  const provided = fromB64url(sig);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, error: "bad_signature" };
  }
  if (typeof claims.sub !== "string" || claims.sub.length === 0 ||
      typeof claims.email !== "string" || claims.email.length === 0) {
    return { ok: false, error: "malformed" };
  }
  // Finite checks matter: NaN/Infinity exp would never compare as expired.
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) ||
      typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) {
    return { ok: false, error: "malformed" };
  }
  if (claims.iat * 1000 > nowMs + 300_000) return { ok: false, error: "malformed" };
  if (claims.exp * 1000 <= nowMs) return { ok: false, error: "expired" };
  if (claims.exp - claims.iat > 86_400) return { ok: false, error: "malformed" };
  return { ok: true, claims };
}

// --- Secret resolution (fail closed live) ---------------------------------
export const DEV_ONLY_JWT_SECRET =
  "wick-dev-only-secret-DO-NOT-USE-IN-PRODUCTION";

export interface AuthSecret {
  readonly secret: string;
  readonly source: "env" | "dev_dry_run";
}

export function resolveAuthSecret(
  env: Readonly<Record<string, string | undefined>>,
): AuthSecret {
  const fromEnv = (env["JWT_SECRET"] ?? "").trim();
  if (fromEnv.length >= 16 && fromEnv !== DEV_ONLY_JWT_SECRET) {
    return { secret: fromEnv, source: "env" };
  }
  const live =
    env["WICK_ORCHESTRATION_MODE"] === "live" ||
    env["NODE_ENV"] === "production";
  if (live) {
    throw new Error(
      "auth refused (fail closed): JWT_SECRET missing or <16 chars in live/production mode",
    );
  }
  return { secret: DEV_ONLY_JWT_SECRET, source: "dev_dry_run" };
}

// --- Service ---------------------------------------------------------------
export const credentialsSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(256),
});

export class AuthError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

export interface AuthResult {
  readonly token: string;
  readonly user: { id: string; email: string };
  readonly authMode: "env_secret" | "dev_dry_run";
}

let cachedDummyHash: string | undefined;
function dummyHash(): string {
  cachedDummyHash ??= hashPassword(randomBytes(24).toString("base64"));
  return cachedDummyHash;
}

export class AuthService {
  public constructor(
    private readonly store: UserStore,
    private readonly authSecret: AuthSecret,
    private readonly now: () => number = Date.now,
  ) {}

  public async register(email: string, password: string): Promise<AuthResult> {
    const normalized = email.trim().toLowerCase();
    if ((await this.store.findByEmail(normalized)) !== undefined) {
      throw new AuthError("email already registered", 409, "email_taken");
    }
    const user: UserRecord = {
      id: randomUUID(),
      email: normalized,
      passwordHash: hashPassword(password),
      createdAt: new Date(this.now()).toISOString(),
    };
    await this.store.insert(user);
    return this.#issue(user);
  }

  public async login(email: string, password: string): Promise<AuthResult> {
    const user = await this.store.findByEmail(email.trim().toLowerCase());
    // Generic failure either way — and same scrypt work either way, so
    // response timing does not reveal whether the account exists.
    const hash = user?.passwordHash ?? dummyHash();
    const ok = verifyPassword(password, hash);
    if (user === undefined || !ok) {
      throw new AuthError("invalid credentials", 401, "invalid_credentials");
    }
    return this.#issue(user);
  }

  #issue(user: UserRecord): AuthResult {
    return {
      token: signJwt({ sub: user.id, email: user.email },
        this.authSecret.secret, 3600, this.now()),
      user: { id: user.id, email: user.email },
      authMode: this.authSecret.source === "env" ? "env_secret" : "dev_dry_run",
    };
  }
}

/** Route guard: claims on success, a 401 Response to return on failure. */
export function requireAuth(
  request: Request,
  secret: string,
  nowMs = Date.now(),
): { claims: JwtClaims } | { response: Response } {
  const header = request.headers.get("authorization") ?? "";
  const token = /^bearer /i.test(header) ? header.slice(7) : "";
  if (token.length === 0) {
    return { response: Response.json({ error: "unauthorized" }, { status: 401 }) };
  }
  const result = verifyJwt(token, secret, nowMs);
  if (!result.ok) {
    return {
      response: Response.json(
        { error: "unauthorized", reason: result.error }, { status: 401 }),
    };
  }
  return { claims: result.claims };
}
