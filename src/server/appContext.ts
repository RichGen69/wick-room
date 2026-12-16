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
  if (typeof e.status === "number" && typeof e.code === "string") {
    return Response.json(
      { error: e.code, message: e.message ?? e.code }, { status: e.status });
  }
  return Response.json(
    { error: "internal", message: e.message ?? "internal error" },
    { status: 500 });
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}
