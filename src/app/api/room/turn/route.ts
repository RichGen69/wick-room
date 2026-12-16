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

export const TurnRequestSchema = z.object({
  accountId: z.string().min(1).max(128),
  characterKey: z.string().min(1).max(128),
  characterName: z.string().min(1).max(128),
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
export class InMemoryRoomPersistenceAdapter implements RoomPersistenceAdapter {
  readonly kind = "in_memory_ephemeral" as const;
  private readonly states = new Map<string, CharacterState>();

  async loadState(
    accountId: string,
    characterKey: string,
    characterName: string,
  ): Promise<CharacterState> {
    const key = `${accountId}:${characterKey}`;
    const existing = this.states.get(key);
    if (existing !== undefined) return existing;
    const fresh: CharacterState = {
      characterKey,
      name: characterName,
      bond: DEFAULT_BOND,
      skills: {},
      lessons: [],
    };
    this.states.set(key, fresh);
    return fresh;
  }

  async saveTurn(accountId: string, result: TurnResult): Promise<void> {
    const key = `${accountId}:${result.nextState.characterKey}`;
    this.states.set(key, result.nextState);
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

export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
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

  const state = await persistenceAdapter.loadState(
    accountId,
    characterKey,
    characterName,
  );
  const result = processTurn(state, {
    userText,
    ...(generatedLine !== undefined ? { generatedLine } : {}),
  });
  await persistenceAdapter.saveTurn(accountId, result);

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
