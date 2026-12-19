# WICK OS Token Minter

Server-side session-token minting so clients (JEET WICK, The Room, Council,
phone) never hold a provider API key. Built 2026-12-19 on Richard's
directive. Code: `src/tokens/tokenMinter.ts`, routes under
`src/app/api/tokens/`.

## Endpoints

| Route | Body | Returns |
|---|---|---|
| `POST /api/tokens/nuance` | `{ endUserId, personaId?, systemPrompt? }` | `{ token, warnings }` |
| `POST /api/tokens/livekit` | `{ identity, room, name?, canPublish?, canSubscribe?, ttlSeconds? }` | `{ token, url, room, expiresAt }` |
| `POST /api/tokens/liveavatar` | `{ avatarId, contextId?, maxSessionDuration? }` | `{ sessionId, token }` |
| `GET /api/tokens/status` | — | configured booleans only, never key values |

All mint routes require `Authorization: Bearer <ROOM_SESSION_TOKEN>`.
No auth configured ⇒ 503 (fail-closed). Provider key absent ⇒
503 `NOT_CONFIGURED`. Rate limit 30/min/client (in-memory per instance).

## Environment (server only — never in client code, never committed)

```
ROOM_SESSION_TOKEN=          # bearer clients must present to mint
WICK_TOKEN_MINTER_LIVE=      # "true" to make real provider calls; absent = dry-run shapes only
WICK_ALLOWED_ORIGINS=        # optional comma list, e.g. https://rich-gang-ai.vercel.app
NUANCE_API_KEY=              # Nuance Labs key (nk_…)
NUANCE_API_URL=              # optional, default https://api.nuancelabs.ai
LIVEKIT_API_KEY=             # LiveKit Cloud project key
LIVEKIT_API_SECRET=          # LiveKit Cloud project secret
LIVEKIT_URL=                 # wss://<project>.livekit.cloud
LIVEAVATAR_API_KEY=          # from app.liveavatar.com/developers (separate from HeyGen key)
```

## Provider shapes (verified from docs 2026-12-19)

- **Nuance Labs**: `POST https://api.nuancelabs.ai/session-tokens`,
  `Authorization: Bearer <key>`, body `personality` / `interface_setup` /
  `end_user_id` → `{ token, warnings }`. Token must be used promptly.
- **LiveKit**: HS256 JWT minted locally; `iss`=API key, `sub`=identity,
  `video` grant `{roomJoin, room, canPublish, canSubscribe}`; TTL capped 1h.
  Note: a LiveKit *agent* still must be built/deployed in LiveKit Cloud for
  characters to speak — the token only admits participants to the room.
- **LiveAvatar**: `POST https://api.liveavatar.com/v1/sessions/token`,
  `X-API-KEY` header, `{ avatar_id, mode:"FULL", context_id? }` →
  `data.session_token`. Client then starts via the LiveAvatar Web SDK.

## Go-live steps (Richard's taps, in order)

1. Keys via secure entry only — never chat, never files:
   Nuance, LiveKit (key+secret+URL), LiveAvatar.
2. Set the env vars above on the host (Railway/Vercel/server of choice).
3. Deploy word from Richard. Nothing deploys without it.
4. Set `WICK_TOKEN_MINTER_LIVE=true`, mint one token per provider,
   verify a real session connects, then flip app labels to CONNECTED.

Dry-run is the default: endpoints return the exact redacted request shape
and make no provider call, so the whole path is testable with zero spend.
