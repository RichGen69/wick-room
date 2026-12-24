/**
 * Process-wide app context wiring the JARVIS stack: auth, characters
 * (seeded), session orchestrator (dry-run by default, shared metrics).
 * In-memory stores = dry-run/dev persistence, honestly labeled; real DB
 * adapters implement the same interfaces. resetAppContext() is the test
 * hook. Nothing here provisions, publishes, contacts, or spends.
 */
import {
  AuthService,
  InMemoryUserStore,
  resolveAuthSecret,
  type AuthSecret,
} from "../auth/auth";
import {
  CharacterService,
  InMemoryCharacterStore,
  seedRoster,
} from "../characters/characters";
import { getSharedMetrics } from "../app/api/metrics/route";
import { loadOrchestrationConfig } from "../orchestration/config";
import { SessionOrchestrator } from "../orchestration/sessionOrchestrator";

export interface SessionOwnership {
  readonly sessionId: string;
  readonly userId: string;
  readonly characterId: string | undefined;
  readonly createdAt: string;
}

export interface AppContext {
  readonly auth: AuthService;
  readonly authSecret: AuthSecret;
  readonly characters: CharacterService;
  readonly orchestrator: SessionOrchestrator;
  readonly ownership: Map<string, SessionOwnership>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

let context: AppContext | undefined;
let seeded: Promise<void> | undefined;

export function getAppContext(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AppContext {
  if (context === undefined) {
    const authSecret = resolveAuthSecret(env);
    const characterStore = new InMemoryCharacterStore();
    context = {
      auth: new AuthService(new InMemoryUserStore(), authSecret),
      authSecret,
      characters: new CharacterService(characterStore),
      orchestrator: new SessionOrchestrator({
        config: loadOrchestrationConfig(env),
        metrics: getSharedMetrics(),
      }),
      ownership: new Map(),
      env,
    };
    seeded = seedRoster(characterStore).then(() => undefined);
    // readyAppContext() still surfaces a seeding failure to its caller;
    // this branch only prevents an unhandled rejection when nobody awaits.
    void seeded.catch(() => undefined);
  }
  return context;
}

/** Await boot seeding before serving character/session routes. */
export async function readyAppContext(
  env?: Readonly<Record<string, string | undefined>>,
): Promise<AppContext> {
  const ctx = getAppContext(env);
  await seeded;
  return ctx;
}

export function resetAppContext(): void {
  context = undefined;
  seeded = undefined;
}

export function errorResponse(error: unknown): Response {
  const e = error as { status?: unknown; code?: unknown; message?: string };
  if (typeof e.status === "number" && Number.isInteger(e.status) &&
      e.status >= 400 && e.status < 600 && typeof e.code === "string") {
    // 5xx messages are internal detail; only 4xx messages are client-safe.
    const message = e.status < 500 ? (e.message ?? e.code) : e.code;
    return Response.json({ error: e.code, message }, { status: e.status });
  }
  // Never echo internal error text (paths, provider detail) to clients.
  return Response.json(
    { error: "internal", message: "internal error" },
    { status: 500 });
}

export const MAX_JSON_BODY_BYTES = 64 * 1024;

/** Bounded JSON body read: huge/slow bodies cannot exhaust memory. */
export async function readJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) return undefined;
  try {
    if (request.body === null) return undefined;
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_JSON_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
    if (size === 0) return undefined;
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}
