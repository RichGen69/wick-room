/**
 * Edge middleware for /api/room/* — rate limiting + bearer session check.
 *
 * Next.js middleware shape (exported `middleware` + `config.matcher`),
 * written against web standards so it typechecks/tests without Next.js.
 * Returning undefined lets the request continue (Next convention);
 * returning a Response short-circuits.
 *
 * Auth honesty: if ROOM_SESSION_TOKEN is not configured the route FAILS
 * CLOSED (503) rather than pretending auth passed. The only escape hatch
 * is WICK_ROOM_ALLOW_UNAUTHENTICATED_DEV=true, for local development, and
 * it must never be set in production. Real per-user session verification
 * (e.g. Supabase Auth JWT) replaces the shared bearer at wiring time.
 *
 * Rate limiting is in-memory per instance — correct for a single instance,
 * approximate across a fleet. A shared store (Upstash/Redis) is the
 * production upgrade; this code does not claim otherwise.
 */

export const config = {
  matcher: ["/api/room", "/api/room/:path*"],
};

const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 60;

interface RateBucket {
  count: number;
  windowStartMs: number;
}

const buckets = new Map<string, RateBucket>();

/** Test/maintenance hook: clear rate-limit state. */
export function resetRateLimits(): void {
  buckets.clear();
}

const MAX_BUCKETS = 10_000;

function clientKey(request: Request): string {
  // NOTE: X-Forwarded-For is only trustworthy behind a proxy that sets/
  // sanitizes it; direct exposure lets clients rotate keys. The bucket
  // cap below bounds the memory damage either way.
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim().slice(0, 64);
  return first !== undefined && first.length > 0 ? first : "unknown";
}

function rateLimited(request: Request, nowMs: number): boolean {
  const key = clientKey(request);
  const bucket = buckets.get(key);
  if (bucket === undefined || nowMs - bucket.windowStartMs >= WINDOW_MS) {
    if (bucket === undefined && buckets.size >= MAX_BUCKETS) {
      // Sweep expired windows; if still full, fail closed for new keys
      // rather than growing the map without bound (key-rotation flood).
      for (const [k, b] of buckets) {
        if (nowMs - b.windowStartMs >= WINDOW_MS) buckets.delete(k);
      }
      if (buckets.size >= MAX_BUCKETS) return true;
    }
    buckets.set(key, { count: 1, windowStartMs: nowMs });
    return false;
  }
  bucket.count += 1;
  return bucket.count > MAX_REQUESTS_PER_WINDOW;
}

/** Constant-time-ish comparison; avoids early-exit timing leaks. */
function tokensMatch(provided: string, expected: string): boolean {
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i += 1) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export function middleware(request: Request): Response | undefined {
  const url = new URL(request.url);
  if (url.pathname !== "/api/room" && !url.pathname.startsWith("/api/room/")) {
    return undefined;
  }

  if (rateLimited(request, Date.now())) {
    return Response.json(
      { error: "rate_limited" },
      { status: 429, headers: { "retry-after": "60" } },
    );
  }

  const expectedToken = process.env["ROOM_SESSION_TOKEN"]?.trim();
  if (expectedToken === undefined || expectedToken.length === 0) {
    if (process.env["WICK_ROOM_ALLOW_UNAUTHENTICATED_DEV"] === "true") {
      return undefined;
    }
    return Response.json(
      { error: "auth_not_configured" },
      { status: 503 },
    );
  }

  const authorization = request.headers.get("authorization") ?? "";
  const provided = /^bearer /i.test(authorization)
    ? authorization.slice("Bearer ".length)
    : "";
  if (provided.length === 0 || !tokensMatch(provided, expectedToken)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  return undefined;
}
