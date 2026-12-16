/**
 * Character roster + Character Studio v0.5 CRUD core.
 * Store is behind CharacterStore; in-memory adapter is the dry-run/dev
 * store. Seed roster matches the pasted Atlas bootstrap (freddy single,
 * jarvis dual, room quadruple) and seeding is idempotent upsert-by-id:
 * re-running never duplicates and never overwrites local edits.
 */
import { z } from "zod";
import {
  SESSION_MODES,
  type SessionMode,
} from "../orchestration/sessionModes";

export interface Character {
  readonly id: string;
  readonly name: string;
  readonly tagline: string;
  readonly thumbnail: string;
  readonly defaultMode: SessionMode;
  readonly seeded: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CharacterStore {
  list(): Promise<Character[]>;
  get(id: string): Promise<Character | undefined>;
  /** Insert only if absent. Returns true if inserted. */
  insertIfAbsent(character: Character): Promise<boolean>;
  upsert(character: Character): Promise<void>;
  remove(id: string): Promise<boolean>;
}

export class InMemoryCharacterStore implements CharacterStore {
  readonly #byId = new Map<string, Character>();
  public async list(): Promise<Character[]> {
    return [...this.#byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  public async get(id: string): Promise<Character | undefined> {
    return this.#byId.get(id);
  }
  public async insertIfAbsent(character: Character): Promise<boolean> {
    if (this.#byId.has(character.id)) return false;
    this.#byId.set(character.id, character);
    return true;
  }
  public async upsert(character: Character): Promise<void> {
    this.#byId.set(character.id, character);
  }
  public async remove(id: string): Promise<boolean> {
    return this.#byId.delete(id);
  }
}

export const SEED_ROSTER: readonly Omit<
  Character, "seeded" | "createdAt" | "updatedAt"
>[] = [
  { id: "freddy", name: "Freddy", tagline: "Digital human — live host",
    thumbnail: "/assets/characters/freddy.png", defaultMode: "single" },
  { id: "jarvis", name: "JARVIS", tagline: "Orchestrator — control plane",
    thumbnail: "/assets/characters/jarvis.png", defaultMode: "dual" },
  { id: "room", name: "THE ROOM", tagline: "AI World — cinematic stage",
    thumbnail: "/assets/characters/room.png", defaultMode: "quadruple" },
];

/** Idempotent: safe to run on every boot / bootstrap. */
export async function seedRoster(
  store: CharacterStore,
  now: () => number = Date.now,
): Promise<{ inserted: number; alreadyPresent: number }> {
  let inserted = 0;
  for (const seed of SEED_ROSTER) {
    const ts = new Date(now()).toISOString();
    if (await store.insertIfAbsent(
      { ...seed, seeded: true, createdAt: ts, updatedAt: ts })) {
      inserted += 1;
    }
  }
  return { inserted, alreadyPresent: SEED_ROSTER.length - inserted };
}

export const characterInputSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  name: z.string().min(1).max(80),
  tagline: z.string().max(160).default(""),
  thumbnail: z.string().max(512).default(""),
  defaultMode: z.enum(
    SESSION_MODES as unknown as [SessionMode, ...SessionMode[]],
  ).default("single"),
});
export type CharacterInput = z.infer<typeof characterInputSchema>;

export class CharacterError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = "CharacterError";
  }
}

export class CharacterService {
  public constructor(
    private readonly store: CharacterStore,
    private readonly now: () => number = Date.now,
  ) {}

  public list(): Promise<Character[]> { return this.store.list(); }

  public async get(id: string): Promise<Character> {
    const found = await this.store.get(id);
    if (found === undefined) {
      throw new CharacterError(`unknown character: ${id}`, 404, "not_found");
    }
    return found;
  }

  public async create(input: CharacterInput): Promise<Character> {
    const ts = new Date(this.now()).toISOString();
    const character: Character = {
      ...input, seeded: false, createdAt: ts, updatedAt: ts,
    };
    if (!(await this.store.insertIfAbsent(character))) {
      throw new CharacterError(
        `character already exists: ${input.id}`, 409, "already_exists");
    }
    return character;
  }

  public async update(
    id: string,
    patch: { [K in keyof Omit<CharacterInput, "id">]?: CharacterInput[K] | undefined },
  ): Promise<Character> {
    const existing = await this.get(id);
    const clean = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined));
    const updated: Character = {
      ...existing, ...clean, id,
      updatedAt: new Date(this.now()).toISOString(),
    };
    await this.store.upsert(updated);
    return updated;
  }

  public async remove(id: string): Promise<void> {
    if (!(await this.store.remove(id))) {
      throw new CharacterError(`unknown character: ${id}`, 404, "not_found");
    }
  }
}
