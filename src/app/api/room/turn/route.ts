/**
 * POST /api/room/turn — one Room turn.
 *
 * Next.js route-handler shape (exported POST taking a Request, returning a
 * Response), written against web standards so it typechecks and tests
 * without a Next.js install. Dropping this folder into a Next app needs no
 * signature change.
 *
 * Persistence boundary (honest): database writes go through
 * RoomPersistenceAdapter. The DEFAULT adapter is in-memory and labelled as
 * such in every response (`persistence: "in_memory_ephemeral"`). A Supabase
 * adapter implementing the same interface against
 * sql/001_room_per_account_schema.sql is future work — TODO(owner-approved
 * wiring): provision Supabase, apply the migration, implement loadState /
 * saveTurn with the service-role key server-side only, then swap via
 * setPersistenceAdapter(). Until then nothing here claims durable storage.
 */

import { z } from "zod";
import { readJson } from "../../../../server/appContext";
import {
  DEFAULT_BOND,
  processTurn,
  type CharacterState,
  type TurnResult,
} from "../../../../core/roomSeamlessOrchestrator";

const BondSchema = z.object({
  affection: z.number().min(0).max(1),
  trust: z.number().min(0).max(1),
  intimacy: z.number().min(0).max(1),
  respect: z.number().min(0).max(1),
});

const noControls = (v: string): boolean => !/[\u0000-\u001f\u007f]/.test(v);
export const TurnRequestSchema = z.object({
  accountId: z.string().min(1).max(128).refine(noControls),
  characterKey: z.string().min(1).max(128).refine(noControls),
  characterName: z.string().min(1).max(128).refine(noControls),
  userText: z.string().min(1).max(4000),
  /**
   * Optional line from an upstream provider integration. Absent = template
   * fallback, labelled in the response. No provider is wired in this code.
   */
  generatedLine: z.string().min(1).max(4000).optional(),
});

export type TurnRequest = z.infer<typeof TurnRequestSchema>;

// ---------------------------------------------------------------------------
// Persistence adapter (Supabase-ready interface, in-memory default)
// ---------------------------------------------------------------------------

export interface RoomPersistenceAdapter {
  readonly kind: "in_memory_ephemeral" | "supabase";
  loadState(
    accountId: string,
    characterKey: string,
    characterName: string,
  ): Promise<CharacterState>;
  saveTurn(
    accountId: string,
    result: TurnResult,
  ): Promise<void>;
}

/**
 * Default adapter. EPHEMERAL: state lives in this process and is lost on
 * restart, and is not shared across instances. It exists so the turn
 * pipeline is real and testable before database wiring — not as storage.
 */
export const MAX_ROOM_STATES = 10_000;

export class InMemoryRoomPersistenceAdapter implements RoomPersistenceAdapter {
  readonly kind = "in_memory_ephemeral" as const;
  private readonly states = new Map<string, CharacterState>();

  // JSON tuple key: "a:b"+"c" and "a"+"b:c" must not share one state
  // (the old `${account}:${character}` join collided across accounts).
  #key(accountId: string, characterKey: string): string {
    return JSON.stringify([accountId, characterKey]);
  }

  #put(key: string, state: CharacterState): void {
    this.states.delete(key); // refresh LRU position
    this.states.set(key, state);
    while (this.states.size > MAX_ROOM_STATES) {
      const oldest = this.states.keys().next().value as string;
      this.states.delete(oldest);
    }
  }

  async loadState(
    accountId: string,
    characterKey: string,
    characterName: string,
  ): Promise<CharacterState> {
    const key = this.#key(accountId, characterKey);
    const existing = this.states.get(key);
    if (existing !== undefined) {
      this.#put(key, existing);
      return existing;
    }
    const fresh: CharacterState = {
      characterKey,
      name: characterName,
      bond: DEFAULT_BOND,
      skills: {},
      lessons: [],
    };
    this.#put(key, fresh);
    return fresh;
  }

  async saveTurn(accountId: string, result: TurnResult): Promise<void> {
    this.#put(this.#key(accountId, result.nextState.characterKey), result.nextState);
  }
}

let persistenceAdapter: RoomPersistenceAdapter =
  new InMemoryRoomPersistenceAdapter();

/** Swap in a real (e.g. Supabase) adapter once provisioned and approved. */
export function setPersistenceAdapter(adapter: RoomPersistenceAdapter): void {
  persistenceAdapter = adapter;
}

export function getPersistenceAdapter(): RoomPersistenceAdapter {
  return persistenceAdapter;
}

// BondSchema is exported for adapter implementers validating stored rows.
export { BondSchema };

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

// Per-account/character turn serialization: parallel turns for the same
// pair would load-modify-save over each other and lose bond/lessons.
const turnChains = new Map<string, Promise<unknown>>();
function serializeTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prior = turnChains.get(key) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  turnChains.set(key, run);
  void run.finally(() => {
    if (turnChains.get(key) === run) turnChains.delete(key);
  }).catch(() => undefined);
  return run;
}

export async function POST(request: Request): Promise<Response> {
  const body: unknown = await readJson(request);
  if (body === undefined) {
    return Response.json(
      { error: "invalid_json" },
      { status: 400 },
    );
  }

  const parsed = TurnRequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      {
        error: "validation_failed",
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400 },
    );
  }

  const { accountId, characterKey, characterName, userText, generatedLine } =
    parsed.data;

  const result = await serializeTurn(
    JSON.stringify([accountId, characterKey]),
    async () => {
      const state = await persistenceAdapter.loadState(
        accountId,
        characterKey,
        characterName,
      );
      const turn = processTurn(state, {
        userText,
        ...(generatedLine !== undefined ? { generatedLine } : {}),
      });
      await persistenceAdapter.saveTurn(accountId, turn);
      return turn;
    },
  );

  return Response.json({
    spokenLine: result.spokenLine,
    spokenLineSource: result.spokenLineSource,
    containment: {
      status: result.containmentStatus,
      violations: result.containmentViolations,
    },
    sanitizationFlags: result.sanitizationFlags,
    slopRemoved: result.slopRemoved,
    commonSenseFlags: result.commonSenseFlags,
    bond: {
      before: result.bondBefore,
      after: result.bondAfter,
      deltas: result.bondDeltas,
    },
    lessonsTaught: result.lessonsTaught,
    skillUpdates: result.skillUpdates,
    cues: result.cues,
    persistence: persistenceAdapter.kind,
  });
}
