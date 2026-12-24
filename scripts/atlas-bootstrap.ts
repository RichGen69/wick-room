/**
 * MongoDB Atlas bootstrap — FILE ONLY, never run against a real cluster
 * from this repo. mongoose is NOT installed (only zod is), so this is
 * written against a minimal driver-shaped interface: it typechecks,
 * prints its plan in dry-run (default), and only attempts a connection
 * when ALL of: MONGO_URI set, --apply passed, and a mongodb driver is
 * actually installed. Creating an Atlas cluster costs money (M10+ in
 * the runbook) and needs Richard's explicit budget approval first.
 *
 *   npm run atlas:bootstrap            # dry-run: prints plan, connects to nothing
 *   MONGO_URI=... npm run atlas:bootstrap -- --apply   # real, post-approval only
 */
import { SEED_ROSTER } from "../src/characters/characters";

export const ATLAS_INDEXES = [
  { collection: "sessions", keys: { userId: 1, createdAt: -1 } },
  { collection: "sessions", keys: { state: 1 } },
  { collection: "sessions", keys: { "providerWorkers.workerId": 1 } },
  { collection: "characters", keys: { id: 1 }, unique: true },
] as const;

interface MinimalCollection {
  createIndex(keys: Record<string, number>,
    options?: { unique?: boolean }): Promise<unknown>;
  updateOne(filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean }): Promise<unknown>;
}
interface MinimalDb { collection(name: string): MinimalCollection }
interface MinimalClient { db(): MinimalDb; close(): Promise<void> }

export async function bootstrap(db: MinimalDb): Promise<void> {
  for (const index of ATLAS_INDEXES) {
    await db.collection(index.collection).createIndex(
      { ...index.keys },
      "unique" in index && index.unique ? { unique: true } : undefined);
    console.log(`[atlas] index ${index.collection} ${JSON.stringify(index.keys)}`);
  }
  for (const character of SEED_ROSTER) {
    // $setOnInsert upsert = idempotent seed, never overwrites edits.
    const ts = new Date().toISOString();
    await db.collection("characters").updateOne(
      { id: character.id },
      { $setOnInsert: { ...character, seeded: true, createdAt: ts, updatedAt: ts } },
      { upsert: true });
  }
  console.log(`[atlas] roster seeded (${SEED_ROSTER.length}, idempotent)`);
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const uri = (process.env["MONGO_URI"] ?? "").trim();
  if (!apply || uri === "") {
    console.log("[atlas] DRY-RUN — nothing connected, nothing written.");
    console.log("[atlas] would create indexes:", JSON.stringify(ATLAS_INDEXES));
    console.log("[atlas] would seed roster:", SEED_ROSTER.map((c) => c.id).join(", "));
    console.log("[atlas] real run needs MONGO_URI + --apply + installed mongodb driver + owner budget approval.");
    return;
  }
  let MongoClient: new (uri: string) => MinimalClient & { connect(): Promise<void> };
  try {
    // Optional dependency, deliberately not installed in this repo.
    const driver = await import("mongodb" as string) as {
      MongoClient: typeof MongoClient;
    };
    MongoClient = driver.MongoClient;
  } catch {
    console.error("[atlas] mongodb driver not installed; refusing to proceed.");
    process.exit(1);
  }
  const client = new MongoClient(uri);
  await client.connect();
  try {
    await bootstrap(client.db());
  } finally {
    await client.close();
  }
}

if (process.argv[1]?.endsWith("atlas-bootstrap.ts")) {
  main().catch((error: unknown) => {
    // Driver errors can embed the connection string (with password).
    const uri = (process.env["MONGO_URI"] ?? "").trim();
    let message = error instanceof Error ? error.message : String(error);
    if (uri) message = message.split(uri).join("<MONGO_URI redacted>");
    message = message.replace(/mongodb(\+srv)?:\/\/[^\s"']+/gi, "mongodb://<redacted>");
    console.error(`[atlas] failed: ${message}`);
    process.exit(1);
  });
}
