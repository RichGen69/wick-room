/**
 * Local dry-run dev server: serves frontend/ and dispatches /api/* to
 * the same route handlers a Next.js deployment would use. This is how
 * the login → dashboard → characters → session flow is demonstrable
 * locally with zero external accounts. NOT a production server.
 *   npm run dev   →  http://127.0.0.1:${JARVIS_API_PORT:-8080}
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { GET as healthz } from "../src/app/api/healthz/route";
import { GET as metrics } from "../src/app/api/metrics/route";
import { POST as register } from "../src/app/api/auth/register/route";
import { POST as login } from "../src/app/api/auth/login/route";
import {
  GET as listCharacters, POST as createCharacter,
} from "../src/app/api/characters/route";
import {
  DELETE as deleteCharacter, GET as getCharacter, PUT as putCharacter,
} from "../src/app/api/characters/[id]/route";
import {
  GET as listSessions, POST as createSession,
} from "../src/app/api/sessions/route";
import {
  DELETE as deleteSession, GET as getSession,
} from "../src/app/api/sessions/[id]/route";
import {
  GET as ps2Status, POST as ps2Signal,
} from "../src/app/api/ps2/signal/route";

const FRONTEND = join(process.cwd(), "frontend");
const TYPES: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".svg": "image/svg+xml",
};

type Handler = (req: Request, ctx?: { params: { id: string } }) =>
  Promise<Response>;

async function dispatch(req: Request): Promise<Response | undefined> {
  const { pathname } = new URL(req.url);
  const method = req.method;
  const exact: Record<string, Handler> = {
    "GET /api/healthz": healthz,
    "GET /api/metrics": metrics,
    "POST /api/auth/register": register,
    "POST /api/auth/login": login,
    "GET /api/characters": listCharacters,
    "POST /api/characters": createCharacter,
    "GET /api/sessions": listSessions,
    "POST /api/sessions": createSession,
    "GET /api/ps2/signal": ps2Status,
    "POST /api/ps2/signal": ps2Signal,
  };
  const hit = exact[`${method} ${pathname}`];
  if (hit !== undefined) return hit(req);
  const charMatch = /^\/api\/characters\/([^/]+)$/.exec(pathname);
  if (charMatch?.[1] !== undefined) {
    let id: string;
    try { id = decodeURIComponent(charMatch[1]); } catch { return undefined; }
    const ctx = { params: { id } };
    if (method === "GET") return getCharacter(req, ctx);
    if (method === "PUT") return putCharacter(req, ctx);
    if (method === "DELETE") return deleteCharacter(req, ctx);
  }
  const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (sessMatch?.[1] !== undefined) {
    let id: string;
    try { id = decodeURIComponent(sessMatch[1]); } catch { return undefined; }
    const ctx = { params: { id } };
    if (method === "GET") return getSession(req, ctx);
    if (method === "DELETE") return deleteSession(req, ctx);
  }
  return undefined;
}

const portRaw = process.env["JARVIS_API_PORT"] ?? "8080";
const port = /^\d{1,9}$/.test(portRaw) ? Number(portRaw) : NaN;
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`[wick-room dev] JARVIS_API_PORT must be 1..65535, got ${portRaw}`);
  process.exit(1);
}
const MAX_BODY_BYTES = 1024 * 1024;
const server = createServer(async (nodeReq, nodeRes) => {
  try {
    const rawPath = nodeReq.url ?? "/";
    if (!rawPath.startsWith("/")) throw new Error("bad request target");
    const url = `http://127.0.0.1:${port}${rawPath}`;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of nodeReq) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        nodeRes.writeHead(413, { "content-type": "application/json" });
        nodeRes.end(JSON.stringify({ error: "body_too_large" }));
        nodeReq.destroy();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);
    const method = nodeReq.method ?? "GET";
    const request = new Request(url, {
      method,
      headers: nodeReq.headers as Record<string, string>,
      ...(body.length > 0 && method !== "GET" && method !== "HEAD" ? { body } : {}),
    });
    const apiResponse = await dispatch(request);
    if (apiResponse !== undefined) {
      nodeRes.writeHead(apiResponse.status,
        Object.fromEntries(apiResponse.headers));
      nodeRes.end(Buffer.from(await apiResponse.arrayBuffer()));
      return;
    }
    if (method !== "GET" && method !== "HEAD") throw new Error("not found");
    const path = new URL(url).pathname;
    let decoded: string;
    try { decoded = decodeURIComponent(path); } catch { throw new Error("bad path"); }
    const file = normalize(join(FRONTEND,
      decoded === "/" ? "index.html" : decoded.slice(1)));
    // sep-terminated prefix: ".../frontend-evil" must not pass as inside
    // ".../frontend" on a bare startsWith check.
    if (file !== FRONTEND && !file.startsWith(FRONTEND + sep)) {
      throw new Error("traversal");
    }
    const content = await readFile(file);
    nodeRes.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    });
    nodeRes.end(method === "HEAD" ? undefined : content);
  } catch {
    if (!nodeRes.headersSent) {
      nodeRes.writeHead(404, { "content-type": "application/json" });
    }
    nodeRes.end(JSON.stringify({ error: "not_found" }));
  }
});
server.headersTimeout = 10_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 100;
// Bind host: loopback by default; containers/platforms must set
// JARVIS_API_HOST=0.0.0.0 or their routing/healthchecks cannot reach a
// loopback-only socket inside the container namespace.
const bindHost = process.env["JARVIS_API_HOST"]?.trim() || "127.0.0.1";
if (!/^[A-Za-z0-9._-]+$/.test(bindHost) && !/^[0-9A-Fa-f:]+$/.test(bindHost)) {
  console.error(`[wick-room dev] JARVIS_API_HOST is not a hostname/IP: ${bindHost}`);
  process.exit(1);
}
if (bindHost !== "127.0.0.1" && bindHost !== "localhost" && bindHost !== "::1") {
  console.warn(`[wick-room dev] WARNING binding ${bindHost} (non-loopback): ` +
    "this dev server has no TLS; put it behind a TLS proxy/tunnel.");
}
server.listen(port, bindHost, () => {
  console.log(`[wick-room dev, DRY-RUN] http://${bindHost}:${port}/login (SPA at /)`);
  console.log("[wick-room dev] healthz: /api/healthz  metrics: /api/metrics");
});
