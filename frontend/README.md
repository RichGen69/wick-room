# Frontend — framework-free SPA (Angular port pending)

Angular is **not** in this repo: no Angular CLI/deps are installed and
scaffolding one needs network installs. This dependency-free SPA
implements the same flow (login → dashboard → characters → Character
Studio → session with labeled PS2 dry-run placeholder) against the same
`/api` contract, so the Angular app is a drop-in port later — same
endpoints, same JWT bearer auth, same payloads.

Run locally: `npm run dev` from repo root, open the printed URL.
API base defaults to same origin; set `window.WICK_API_BASE` before
`app.js` loads to point at a deployed API (CORS then applies).
