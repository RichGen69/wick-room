/**
 * Local dry-run dev server: serves frontend/ and dispatches /api/* to
 * the same route handlers a Next.js deployment would use. This is how
 * the login → dashboard → characters → session flow is demonstrable
 * locally with zero external accounts. NOT a production server.
 *   npm run dev   →  http://127.0.0.1:${JARVIS_API_PORT:-8080}
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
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
    const ctx = { params: { id: decodeURIComponent(charMatch[1]) } };
    if (method === "GET") return getCharacter(req, ctx);
    if (method === "PUT") return putCharacter(req, ctx);
    if (method === "DELETE") return deleteCharacter(req, ctx);
  }
  const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (sessMatch?.[1] !== undefined) {
    const ctx = { params: { id: decodeURIComponent(sessMatch[1]) } };
    if (method === "GET") return getSession(req, ctx);
    if (method === "DELETE") return deleteSession(req, ctx);
  }
  return undefined;
}

const port = Number(process.env["JARVIS_API_PORT"] ?? 8080);
createServer(async (nodeReq, nodeRes) => {
  const url = `http://127.0.0.1:${port}${nodeReq.url ?? "/"}`;
  const chunks: Buffer[] = [];
  for await (const chunk of nodeReq) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const request = new Request(url, {
    method: nodeReq.method ?? "GET",
    headers: nodeReq.headers as Record<string, string>,
    ...(body.length > 0 ? { body } : {}),
  });
  try {
    const apiResponse = await dispatch(request);
    if (apiResponse !== undefined) {
      nodeRes.writeHead(apiResponse.status,
        Object.fromEntries(apiResponse.headers));
      nodeRes.end(Buffer.from(await apiResponse.arrayBuffer()));
      return;
    }
    const path = new URL(url).pathname;
    const file = normalize(join(FRONTEND,
      path === "/" ? "index.html" : path.slice(1)));
    if (!file.startsWith(FRONTEND)) throw new Error("traversal");
    const content = await readFile(file);
    nodeRes.writeHead(200,
      { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    nodeRes.end(content);
  } catch {
    nodeRes.writeHead(404, { "content-type": "application/json" });
    nodeRes.end(JSON.stringify({ error: "not_found" }));
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`[wick-room dev, DRY-RUN] http://127.0.0.1:${port}/login (SPA at /)`);
  console.log("[wick-room dev] healthz: /api/healthz  metrics: /api/metrics");
});
