# Rich Gang AI — Go-live runbook (corrected to this repo's reality)

Saved 2026-12-14 per Richard's approval, from a runbook pasted from
another AI system, corrected where it conflicted with reality.
**Nothing in this document is deployed. Nothing deploys, and no money
is spent, without Richard's explicit word on that step and its budget.**

## True component status in this repo

| Component | Status |
|---|---|
| Auth (register/login, scrypt, HS256 JWT, guards) | Built, dry-run (in-memory users, dev secret labeled; live fails closed without `JWT_SECRET`) |
| Backend API (healthz, characters, auth-gated sessions) | Built, dry-run; runnable locally via `npm run dev` |
| Character Studio v0.5 CRUD on `/api/characters` | Built, dry-run (framework-free frontend; Angular port pending — no Angular CLI/deps in repo) |
| Frontend login → dashboard → characters → session | Built, dry-run static SPA in `frontend/` |
| BullMQ-semantics provisioning queue | Built as in-memory adapter (bullmq/ioredis not installed); idempotent IDs + backoff tested |
| RunPod provider | Dry-run adapter only, orphan-proof registry; **no account, no key, no pods** |
| Quadruple = 4 slots → `gpusNeeded()` | Built, test-locked (dual = 2 added for JARVIS roster default) |
| Prometheus `/api/metrics` + alerts | Built; metric names are `wick_*` (pasted `jarvis_*` names corrected in `ops/alerts.yml`, test-verified) |
| Execution-graph planner (cycle + duplicate detection) | Built in TypeScript (not Rust; Rust port must carry identical rules) |
| Unreal cue tracking (fired/gated/failed) | Built, dry-run dispatcher; no Unreal connected |
| MongoDB Atlas bootstrap | File only (`scripts/atlas-bootstrap.ts`), dry-run by default; mongoose/driver not installed; **no cluster exists** |
| RunPod worker image + entrypoint | Files only (`deploy/runpod/`); not built/pushed; entrypoint exits loudly without a real runtime |
| Pixel Streaming 2 player + signal route | Player = labeled dry-run placeholder; `/api/ps2/signal` reports `dry_run` until `PIXEL_STREAMING_SIGNAL_URL` set; no signal server, no TURN |
| Railway config + CI workflow | Files only (`railway.json`, `.github/workflows/ci.yml`); no Railway project, repo not on GitHub |
| docker-compose local stack | File only; docker unavailable in build VM, never run |

## Cost warnings (read before any step below)

- **MongoDB Atlas M10+**: paid monthly cluster.
- **Railway**: paid services (API + Redis) beyond trial credit.
- **RunPod GPUs**: hourly billing per pod; quadruple = 4 GPUs.
- **TURN/coturn + PS2 host**: server cost + bandwidth.
Each needs Richard's explicit budget approval. The kill switch is
`RUNPOD_DRY_RUN=true`: forces simulated provisioning no matter what
else is configured (implemented in `src/orchestration/config.ts`,
test-locked). Live provisioning additionally requires
`WICK_ORCHESTRATION_MODE=live`, `RUNPOD_API_KEY`, `REDIS_URL`, and
`WICK_ORCHESTRATION_LIVE_APPROVED=true` — all four, fail closed.

## 1. Local verification (works today, $0)
    npm install
    npm test                 # 70 tests, all dry-run
    npm run dev              # http://127.0.0.1:8080 (JARVIS_API_PORT overrides)
    curl http://127.0.0.1:8080/api/healthz   # {"ok":true,"dryRun":true,...}
    curl http://127.0.0.1:8080/api/metrics | head   # wick_* metrics
    # Browser → http://127.0.0.1:8080/ → Register → Dashboard →
    # Characters → launch "room" (quadruple) → session shows labeled
    # dry-run PS2 placeholder. (Pasted runbook's :4200/login assumed
    # Angular; this repo serves the SPA from the API port instead.)

## 2. MongoDB Atlas (paid — approval first)
    - Create cluster (runbook said M10+; confirm size/price with Richard)
    - Network Access → Railway egress IPs (never 0.0.0.0/0 in production)
    - Database Access → create user `jarvis`
    - Copy connection string → MONGO_URI in Railway env
    - Install a driver (`mongodb` or mongoose) — not currently installed
    - npm run atlas:bootstrap            # dry-run plan first
    - MONGO_URI=... npm run atlas:bootstrap -- --apply
    - Then implement Mongo adapters for UserStore/CharacterStore/session
      persistence (interfaces exist; adapters do not yet)

## 3. Redis on Railway (paid — approval first)
    - Add Redis plugin; copy REDIS_URL → API env
    - Implement the BullMQ adapter behind ProvisioningQueue
      (interface + semantics exist; adapter does not yet)

## 4. Railway backend deploy (paid — approval first)
    - railway login && railway link && railway up --service jarvis-api
    - Set env from .env.example production values (real JWT_SECRET!)
    - Verify: curl https://<actual-railway-domain>/api/healthz
      (api.richgang.ai does not exist until DNS is bought/pointed)

## 5. RunPod worker (GPU hourly spend — approval first)
    - Build real Unreal/PS2 image (deploy/runpod/README.md), push, template
    - Set RUNPOD_API_KEY + RUNPOD_DEFAULT_IMAGE in Railway
    - Implement the real RunPod provider adapter (dry-run adapter exists)
    - Flip RUNPOD_DRY_RUN=false + live flags; launch "single" first;
      verify pod in RunPod console; watch orphan alert

## 6. Pixel Streaming 2 (host + TURN cost — approval first)
    - Stand up PS2 signalling; set PIXEL_STREAMING_SIGNAL_URL=wss://…
    - Set TURN_URL/USER/PASS (coturn); verify iframe renders real video

## 7. Frontend deploy
    - Static `frontend/` can deploy to Vercel/Netlify as-is (free tier);
      set window.WICK_API_BASE to the API origin + CORS_ORIGINS on API
    - Angular port: same /api contract, drop-in when scaffolded

## 8. Prometheus
    - Scrape the API's actual host/port (JARVIS_API_HOST/PORT — generated
      by src/observability/scrapeConfig.ts, never assumed localhost:3000)
    - Load ops/alerts.yml (wick_* names); confirm series appear

## Rollback
    - Railway: `railway rollback`
    - RunPod: delete pods matching the session/worker registry ids
    - Sessions stuck provisioning: queue retry limit + backoff, then fail

## Kill switch
    - RUNPOD_DRY_RUN=true → all provisioning simulated, no new pods;
      existing pods stay until their sessions are deleted
