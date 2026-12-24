# Wick Room

A contained, per-account character room: pure TypeScript turn engine,
post-generation containment kernel, single-tick stage controller, and a
sealed external bridge. Characters live in-world only — they never escape,
never contact outside, never spend, sign, or publish. That is enforced in
code (`src/core/containmentKernel.ts`), not just promised in a prompt.

**Status: production-shaped core, not a deployed product.** The logic below
is real and tested. The integrations around it are not wired yet, and this
README says exactly where those boundaries are. Nothing here has been
published, and no provider keys exist in this codebase.

## Layout

| Path | What it is |
|---|---|
| `sql/001_room_per_account_schema.sql` | Postgres + pgvector schema: `account_universes`, `character_dna`, `ledger_events` (append-only), `world_objects`, RLS per-account isolation |
| `src/core/containmentKernel.ts` | IN_WORLD_ONLY enforcement (escape / outside-contact / spend / sign / publish blocks), anti-AI-slop stripping, external-input sanitization (injection, HTML/script) |
| `src/core/worldviewAndRealism.ts` | God-governance framing (Jesus governance as the guardrail), biblical literacy, practical common sense, human-realism speech directive, system-directive builder |
| `src/core/roomSeamlessOrchestrator.ts` | Unified turn engine: sanitize → containment/anti-slop → gradual bounded 4-axis bond drift (affection, trust, intimacy, respect) → taught lessons + skill XP → synchronized shader/soundstage/avatar cues. Pure, deterministic, no I/O |
| `src/render/roomUnifiedStageController.ts` | Single-tick stage controller: frame pacing governor, shader uniform bridge, soundstage audio/sub-bass cues, Simli ClearBuffer interruption. Framework-agnostic — bridges are interfaces, no hard WebGL dependency |
| `src/app/api/room/turn/route.ts` | Zod-validated turn route (Next.js route-handler shape, web-standards Request/Response). Returns spoken line, containment status, bond/skill/lesson updates, rendering/audio cues |
| `src/middleware.ts` | Edge rate limiting + bearer session check for `/api/room/*` (Next.js middleware shape). Fails closed when no token is configured |
| `src/bridges/moltbookRelay.ts` | Quarantined external relay — **disabled by default, hard Charter gate** (see below) |
| `tests/` | `node:test` suites run via `tsx` |

## JARVIS stack (built 2026-12-14, dry-run)

Auth, characters, sessions, frontend, PS2 status, deploy files, and the
corrected go-live runbook. Full status table + costs + kill switch:
[docs/GO_LIVE_RUNBOOK.md](docs/GO_LIVE_RUNBOOK.md). Summary:

| Piece | Status |
|---|---|
| `src/auth/auth.ts` register/login, scrypt, HS256 JWT, guards | Built, dry-run (in-memory users; live fails closed without `JWT_SECRET`) |
| `src/app/api/{healthz,auth,characters,sessions,ps2}` | Built, dry-run; sessions auth-gated into the orchestrator, quadruple = 4 slots |
| `src/characters/` roster seed (freddy/jarvis/room) + Studio CRUD | Built, dry-run, idempotent seed |
| `frontend/` login → dashboard → characters → studio → session | Built static SPA (Angular not in repo — no CLI/deps; same `/api` contract, drop-in port) |
| `scripts/dev-server.ts` (`npm run dev`) | Local dry-run server: SPA + API on `JARVIS_API_PORT` (default 8080) |
| `scripts/atlas-bootstrap.ts` | File only, dry-run default; mongoose/driver not installed, no cluster |
| `deploy/runpod/`, `railway.json`, `docker-compose.yml`, `Dockerfile`, `.github/workflows/ci.yml`, `ops/alerts.yml` | Files only; nothing built, pushed, or deployed; alerts use real `wick_*` metric names (test-verified) |
| RunPod / Redis / Mongo / PS2 / TURN | Not connected; no accounts, no keys, no spend. `RUNPOD_DRY_RUN=true` kill switch forces simulation |

## Run it

Requires Node ≥ 20 (developed on v24).

```sh
npm install
npm run typecheck   # npx tsc --noEmit, strict mode
npm test            # node:test suites via tsx
npm run dev         # dry-run SPA + API at http://127.0.0.1:8080
```

No server is started by these commands. The route/middleware use Next.js
shapes but no Next.js dependency, so they typecheck and test standalone;
dropping `src/app/` + `src/middleware.ts` into a Next app needs no signature
change.

## The Moltbook relay Charter gate

`src/bridges/moltbookRelay.ts` is **disabled by default and sealed**.
Characters never publish outside the Room. Concretely:

- `publish()` always returns `blocked_charter_gate`.
- The file contains no network code at all; while sealed, no network call
  can be made.
- `MOLTBOOK_RELAY_ENABLED` in the environment does **not** enable it — the
  gate is in code, not configuration.
- Incoming external text is quarantined as untrusted rumor (sanitized,
  `trustLevel: 0`, structurally never instructions).
- **Enabling requires explicit future approval from the owner,
  Richard Lambeth, naming this relay.** That approval, its date, and its
  scope must be recorded in the bridge header before any network code is
  written.

## Production boundaries — what still needs wiring

Honest list. None of the following exists yet; none is faked in code.

1. **Database (Supabase).** `sql/001_room_per_account_schema.sql` is a
   migration to apply to a provisioned Postgres + pgvector database. The
   turn route writes through a `RoomPersistenceAdapter` interface; the
   default adapter is **in-memory and ephemeral** (lost on restart, not
   shared across instances) and labels itself `in_memory_ephemeral` in
   every response. A Supabase adapter (service-role key server-side only,
   RLS as defined in the migration) must be implemented and swapped in via
   `setPersistenceAdapter()` before any durability claim is made.
2. **Provider keys.** No keys exist and none are in code — `.env.example`
   holds placeholders only, and `.env*` (except the example) is
   git-ignored. Still needed, each behind its own approval: a model
   provider (OpenAI / Gemini) to generate character lines (until then the
   route's template fallback is used and labelled
   `template_fallback_no_provider`), ElevenLabs (voice), Deepgram (speech
   recognition), Simli / LiveAvatar / HeyGen / Nuance (avatar), LiveKit
   (rooms/WebRTC transport).
3. **WebGL / WebRTC scene mounts.** The stage controller emits cues through
   bridge interfaces. A real renderer (shader uniforms), a WebAudio
   soundstage, and an avatar session implementing `clearBuffer()` must be
   mounted by the host app.
4. **Auth.** Middleware checks a shared bearer token (`ROOM_SESSION_TOKEN`)
   and fails closed without one. Per-user session verification (e.g.
   Supabase Auth JWT, matching the RLS `auth.uid()` policies) replaces it
   at wiring time. Rate limiting is in-memory per instance; a shared store
   (Redis/Upstash) is the fleet-wide upgrade.
5. **Containment is a guardrail, not a proof.** Pattern enforcement catches
   stated intent on every generated line; novel phrasings need the system
   directive plus human review of blocked/allowed samples over time.

## Observability + orchestration layer (added 2026-12-14, dry-run)

Richard approved building the pasted observability/orchestration spec
into this repo, corrected, as **dry-run scaffolding only**. Architecture
intent: Angular → JARVIS API → Redis/BullMQ → RunPod GPU workers →
Pixel Streaming 2 → Angular, with Prometheus monitoring the API, queue,
GPU sessions, agent execution, and Unreal events. **Honest status: none
of Angular, Redis, RunPod, a GPU, Prometheus, or Unreal is connected.**
What exists is the typed core, interfaces, in-memory/dry-run adapters,
metrics, and tests — ready to wire, claiming nothing live.

Routing decision (Richard's): **Quadruple = four independently managed
simultaneous streams** — four logical session slots, independently
scheduled, one Pixel Streaming 2 connection each, GPU allocation from
actual worker capacity, overflow autoscaled through RunPod, one
dedicated baseline worker plus autoscaling capacity, and a separate
High Performance mode for multi-GPU sessions.

| Path | What it is |
|---|---|
| `src/orchestration/sessionModes.ts` | Mode definitions + slot/GPU math: single 1×1, quadruple 4 slots/4 streams/4 GPUs, high_performance ≥2 GPUs/stream; capacity allocation, baseline first, overflow reported |
| `src/orchestration/sessionLifecycle.ts` | provisioning → streaming → draining → ended (+failed), JARVIS monitor interface + in-memory monitor |
| `src/orchestration/provisioningQueue.ts` | BullMQ-semantics queue interface + in-memory dry-run adapter: deterministic job IDs, exponential backoff, idempotent enqueue/process |
| `src/orchestration/workerRegistry.ts` | Provider adapter interface, labelled dry-run RunPod simulation, orphan-proof registry + reconciliation |
| `src/orchestration/executionGraph.ts` | Execution-graph planner: duplicate-ID rejection, unknown-dependency rejection, cycle detection with path, dependency-ordered waves |
| `src/orchestration/animationCues.ts` | Unreal cue ledger + dry-run dispatcher: fired / gated / failed accounting |
| `src/orchestration/sessionOrchestrator.ts` | Facade: plan → allocate → overflow-provision → streaming → drain/end, metrics throughout |
| `src/orchestration/config.ts` | Dry-run default; live mode fails closed without RunPod key + Redis URL + owner-approval flag |
| `src/observability/metrics.ts` | Prometheus registry (counter/gauge/histogram, exposition format); bounded labels only |
| `src/observability/scrapeConfig.ts` | Scrape config from actual `JARVIS_API_HOST`/`JARVIS_API_PORT`; fails loudly if unconfigured |
| `src/app/api/metrics/route.ts` | `GET /api/metrics` exposition endpoint |
| `ops/prometheus.yml.example` | Templated scrape config example |

Corrections from the spec review, baked in and test-locked:

1. **Scrape target** is the API's actual configured address/port, never
   an assumed `localhost:3000`; generation throws if unconfigured.
2. **No `user_id` label** (nor account/session/email/etc.) — the metrics
   registry rejects forbidden label names at definition time, fixes
   label sets up front, and caps series cardinality. Labels are bounded
   enums only: route class, session mode, outcome, provider, queue.
3. **Queue**: stable deterministic job IDs, retries with exponential
   backoff (1s→2s→4s… capped 60s), idempotent provisioning — the same
   job ID never provisions twice, at enqueue, process, or provider.
   (BullMQ/Redis are not installed; the adapter is in-memory dry-run
   behind the interface a BullMQ adapter will implement.)
4. **Orphan-proof workers**: provider-created workers are recorded in
   the registry before any session/DB update; a failed update leaves
   the worker tracked and flagged, and reconciliation reports provider
   workers with no matching session as orphans (also a Prometheus
   gauge, `wick_orphan_workers`).
5. **Quadruple = four rendering sessions** (the spec bug requested two
   GPUs); slot/GPU math for all modes is tested.
6. **Planner**: duplicate node IDs rejected, cycles detected with the
   cycle path, dependency-ordered plan with parallel waves. The spec
   described a Rust planner; this repo is TypeScript, so identical
   rules live here — a Rust port must carry the same guarantees/tests.
7. **Unreal cues**: fired / gated / failed all counted in the ledger
   and `wick_unreal_cues_total`; gated cues are never silently dropped.
8. **Dry-run safety**: provisioning defaults to dry-run; simulated
   workers are labelled `dryrun-worker-*` / `dryRun: true` in code and
   results. Real provider injection is refused unless live mode +
   credentials + `WICK_ORCHESTRATION_LIVE_APPROVED=true` are all set.
   Charter containment is untouched — the Moltbook relay remains
   quarantined exactly as above; nothing here publishes, contacts
   outside, or spends.

To go live, Richard must supply: a RunPod account + API key via secure
entry, a Redis instance (for the BullMQ adapter), GPU budget approval
(baseline + autoscaling spend), the deployed JARVIS API host/port for
Prometheus, and an Unreal/Pixel Streaming 2 host. Until then this layer
runs dry-run only.

## RGAP round 2 hardening (2026-12-24)

Deep audit pass, tests 83 → 111 (`tests/round2.test.ts`). Highlights:
character ownership (seeded roster immutable via API; only owners mutate
their characters), per-user session cap (8) + orchestrator cap (256),
concurrent same-id session dedupe and provisioning-failure cleanup (no
leaked fleet capacity/workers), register race closed, JWT/scrypt hostile-
input hardening, login timing equalized, containment unicode normalization
(zero-width/curly-apostrophe/fullwidth bypasses), room-state key collision
+ LRU bound + per-pair turn serialization, bounded JSON bodies everywhere,
LiveKit view-only tokens can no longer publish data-channel control,
provider failures are 502s (not crashes), metrics/scrape-config injection
guards, execution-graph Kahn planner (deep chains no longer stack-overflow),
dev-server body cap/timeouts/traversal fix and `JARVIS_API_HOST` bind
(containers set `0.0.0.0`), optional `METRICS_TOKEN` gate for `/api/metrics`.
Still dry-run / NOT CONNECTED exactly as labeled elsewhere; no provider
calls, spend, or deploys were made for this pass.

## Secrets rule

Never commit a filled env file, never put a key in code, never invent a
key. `.env.example` placeholders only.

---

## Rights reserved

© Rich Gang AI Productions. All rights reserved. Viewing this repository grants no right to use the code, IP, characters, brand, or artwork. Those rights transfer only through a sale.
