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
  matcher: ["/api/room/:path*"],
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

function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first !== undefined && first.length > 0 ? first : "unknown";
}

function rateLimited(request: Request, nowMs: number): boolean {
  const key = clientKey(request);
  const bucket = buckets.get(key);
  if (bucket === undefined || nowMs - bucket.windowStartMs >= WINDOW_MS) {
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
  if (!url.pathname.startsWith("/api/room/")) {
    return undefined;
  }

  if (rateLimited(request, Date.now())) {
    return Response.json(
      { error: "rate_limited" },
      { status: 429, headers: { "retry-after": "60" } },
    );
  }

  const expectedToken = process.env["ROOM_SESSION_TOKEN"];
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
  const provided = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  if (provided.length === 0 || !tokensMatch(provided, expectedToken)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  return undefined;
}
