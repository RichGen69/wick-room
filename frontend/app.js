"use strict";
/* Framework-free SPA: login -> dashboard -> characters -> session.
   Talks to the same /api contract the Angular port will use.
   API base: same origin by default; set window.WICK_API_BASE to override. */
const API = window.WICK_API_BASE || "";
const app = document.getElementById("app");
const nav = document.getElementById("nav");
const token = () => localStorage.getItem("wick_token") || "";
async function api(path, options = {}) {
  const res = await fetch(API + path, {
    signal: AbortSignal.timeout(15000),
    ...options,
    headers: { "content-type": "application/json",
      ...(token() ? { authorization: "Bearer " + token() } : {}),
      ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || res.status);
  return data;
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function badge() {
  try {
    const h = await api("/api/healthz");
    document.getElementById("mode-badge").textContent =
      h.dryRun ? "DRY-RUN" : "LIVE";
  } catch { document.getElementById("mode-badge").textContent = "API DOWN"; }
}

function viewLogin(mode = "login") {
  nav.hidden = true;
  app.innerHTML = `<h1>${mode === "login" ? "Log in" : "Register"}</h1>
    <form id="f"><input name="email" type="email" required placeholder="email">
    <input name="password" type="password" required minlength="8" placeholder="password (min 8)">
    <p class="error" id="err"></p><button>${mode === "login" ? "Log in" : "Create account"}</button></form>
    <p class="dim">${mode === "login"
      ? 'No account? <a href="#/register">Register</a>'
      : 'Already registered? <a href="#/login">Log in</a>'}
    · Dry-run accounts live in server memory only.</p>`;
  document.getElementById("f").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const r = await api("/api/auth/" + mode, { method: "POST",
        body: JSON.stringify({ email: fd.get("email"), password: fd.get("password") }) });
      localStorage.setItem("wick_token", r.token);
      location.hash = "#/dashboard";
    } catch (err) { document.getElementById("err").textContent = err.message; }
  };
}

async function viewDashboard() {
  nav.hidden = false;
  const [{ characters }, { sessions }] = await Promise.all([
    api("/api/characters"), api("/api/sessions")]);
  app.innerHTML = `<h1>Dashboard</h1>
    <p>${characters.length} characters · ${sessions.length} active session(s)</p>
    ${sessions.map((s) => `<div class="card"><strong>${esc(s.mode)}</strong>
      ${esc(s.characterId || "")} — ${esc(s.state)}, ${s.streamSlots} slot(s),
      ${s.totalGpus} GPU(s)${s.dryRun ? " (dry-run)" : ""}
      <a href="#/session/${esc(encodeURIComponent(s.sessionId))}">open</a></div>`).join("")}
    <p><a href="#/characters">Launch a character →</a></p>`;
}

async function viewCharacters() {
  nav.hidden = false;
  const { characters } = await api("/api/characters");
  app.innerHTML = `<h1>Characters</h1>` + characters.map((c) => `
    <div class="card"><strong>${esc(c.name)}</strong> <span class="dim">${esc(c.tagline)}</span>
    <p class="dim">default mode: ${esc(c.defaultMode)}${c.seeded ? " · seeded" : ""}</p>
    <button data-launch="${esc(c.id)}">Launch ${esc(c.defaultMode)}</button></div>`).join("");
  app.querySelectorAll("[data-launch]").forEach((b) => b.onclick = async () => {
    try {
      const { session } = await api("/api/sessions", { method: "POST",
        body: JSON.stringify({ characterId: b.dataset.launch }) });
      location.hash = "#/session/" + encodeURIComponent(session.sessionId);
    } catch (err) { app.insertAdjacentHTML("beforeend",
      `<p class="error">${esc(err.message)}</p>`); }
  });
}

async function viewStudio() {
  nav.hidden = false;
  const { characters } = await api("/api/characters");
  app.innerHTML = `<h1>Character Studio v0.5</h1>
    <form id="f" class="card"><strong>New character</strong>
    <input name="id" required pattern="[a-z0-9][a-z0-9-]{0,63}" placeholder="id (slug)">
    <input name="name" required placeholder="name">
    <input name="tagline" placeholder="tagline">
    <select name="defaultMode"><option>single</option><option>dual</option>
    <option>quadruple</option><option>high_performance</option></select>
    <p class="error" id="err"></p><button>Create</button></form>` +
    characters.map((c) => `<div class="card"><strong>${esc(c.name)}</strong>
      <span class="dim">${esc(c.id)} · ${esc(c.defaultMode)}</span>
      <button class="ghost" data-del="${esc(c.id)}">Delete</button></div>`).join("");
  document.getElementById("f").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api("/api/characters", { method: "POST", body: JSON.stringify(
        Object.fromEntries(fd)) });
      viewStudio();
    } catch (err) { document.getElementById("err").textContent = err.message; }
  };
  app.querySelectorAll("[data-del]").forEach((b) => b.onclick = async () => {
    try {
      await api("/api/characters/" + encodeURIComponent(b.dataset.del),
        { method: "DELETE" });
      viewStudio();
    } catch (err) {
      // Seeded/other-owner characters refuse deletion (403) — say so
      // instead of an unhandled rejection and a silently stale list.
      app.insertAdjacentHTML("beforeend",
        `<p class="error">${esc(err.message)}</p>`);
    }
  });
}

async function viewSession(id) {
  nav.hidden = false;
  const { session } = await api("/api/sessions/" + encodeURIComponent(id));
  const placeholder = `<body style="background:#000;color:#d4af37;font-family:sans-serif;
    display:grid;place-items:center;height:100vh;margin:0;text-align:center">
    <div><h2>PIXEL STREAMING 2 — DRY-RUN PLACEHOLDER</h2>
    <p>${esc(session.mode)} · ${session.streamSlots} stream(s) · ${session.totalGpus} GPU(s) simulated.<br>
    No signal server, no GPU, no video. This frame is labeled, not faked.</p></div></body>`;
  app.innerHTML = `<h1>Session — ${esc(session.characterId || session.mode)}</h1>
    <p class="dim">state ${esc(session.state)} · slots ${session.streamSlots} ·
    PS2 connections ${session.pixelStreamingConnections} · PS2 ${esc(session.ps2.mode)}</p>
    <iframe class="stage" title="Pixel Streaming stage (dry-run)"
      srcdoc="${esc(placeholder)}"></iframe>
    <p><button id="end">End session</button></p>`;
  document.getElementById("end").onclick = async () => {
    try {
      await api("/api/sessions/" + encodeURIComponent(id), { method: "DELETE" });
    } catch { /* already ended/gone — dashboard is still the way out */ }
    location.hash = "#/dashboard";
  };
}

async function route() {
  badge();
  const hash = location.hash || "#/login";
  try {
    if (hash === "#/register") return viewLogin("register");
    if (hash === "#/login" || !token()) return viewLogin("login");
    if (hash === "#/dashboard") return await viewDashboard();
    if (hash === "#/characters") return await viewCharacters();
    if (hash === "#/studio") return await viewStudio();
    if (hash.startsWith("#/session/")) return await viewSession(hash.slice(10));
    return viewLogin("login");
  } catch (err) {
    if (String(err.message).includes("unauthorized")) {
      localStorage.removeItem("wick_token"); return viewLogin("login");
    }
    app.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}
document.getElementById("logout").onclick = () => {
  localStorage.removeItem("wick_token"); location.hash = "#/login"; route();
};
addEventListener("hashchange", route);
route();
