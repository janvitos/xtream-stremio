#!/usr/bin/env node
// Xtream VOD: a Stremio addon that adds an Xtream Codes account's movies and series as
// stream sources on Stremio's own title pages (matched by IMDb ID through TMDB).
// One file, no dependencies. Settings page at /configure.
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";

const PORT = Number(process.env.PORT) || 7000;
const DATA = path.join(import.meta.dirname, "data");
const FILES = {
  settings: path.join(DATA, "settings.json"),
  state: path.join(DATA, "state.json"),
  index: path.join(DATA, "index.json"),
};
const UA = "okhttp/4.12.0";
const REFRESH_HOUR = 3; // scheduled refreshes (except hourly) run at 03:00 server time
const HOUR = 3600e3, DAY = 24 * HOUR;
const INTERVALS = ["never", "monthly", "weekly", "daily", "hourly"];
const TEST_IMDB = "tt0133093", TEST_TMDB = 603; // The Matrix, to check the TMDB key

let settings = { server: "", username: "", password: "", tmdbKey: "", tags: [], interval: "daily" };
let state = { lastAttempt: 0, lastSuccess: 0, lastError: null };
let index = null; // { builtAt, movies: {tmdb: [[id, ext, name, tag]]}, series: {tmdb: [[id, name, tag]]}, tags: {TAG: [movies, series]}, counts }
let tagRank = new Map();
let refreshing = false;
const findCache = new Map(); // imdb id -> { t, movie, tv }
const seriesCache = new Map(); // series id -> { t, eps: {"season:episode": [episodeId, ext]} }

// ---------- helpers ----------
function scrub(x) {
  let s = String(x);
  for (const v of [settings.password, settings.username, settings.tmdbKey]) if (v && v.length > 3) s = s.split(v).join("***");
  return s;
}
const log = (...a) => console.log(...a.map(scrub));
const errMsg = (e) => scrub(`${e?.message || e}${e?.cause?.code ? ` (${e.cause.code})` : ""}`);
const configured = (c = settings) => !!(c.server && c.username && c.password && c.tmdbKey);

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; }
}
async function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(tmp, file);
}
// Index key from the provider's "tmdb" field: normally a TMDB ID, sometimes an IMDb ID ("tt…"),
// sometimes a TMDB ID with a stray "/" or "-". Anything else (e.g. person IDs "nm…") is unusable.
function keyOf(x) {
  const s = String(x ?? "").trim();
  if (/^tt\d+$/.test(s)) return s;
  const m = /^\/?(\d+)-?$/.exec(s);
  return m && Number(m[1]) ? m[1] : null;
}

// Language/version tag from the provider's title prefix: "EN - ", "PL 4K - ", "[SE] ", "4K - ", "SC-4K-HDR | "
const TAG_RX = /^\s*(?:\[([^\]]{1,10})\]|([A-Z]{1,4}\+?(?:[ -]+4K(?:-HDR)?)?|4K)(?:\s+[-|]\s*|\s*[-|]\s+))/;
function tagOf(name) {
  const m = TAG_RX.exec(name || "");
  return m ? (m[1] || m[2]).toUpperCase().replace(/\s+/g, " ").trim() : "NO TAG";
}

function setIndex(next) {
  index = next;
  tagRank = new Map(
    Object.entries(next?.tags || {})
      .sort((a, b) => b[1][0] + b[1][1] - (a[1][0] + a[1][1]))
      .map(([t], i) => [t, i]),
  );
}

// ---------- provider + TMDB ----------
async function xtream(cfg, params, timeout = 120e3) {
  const u = new URL("/player_api.php", cfg.server);
  u.search = new URLSearchParams({ username: cfg.username, password: cfg.password, ...params });
  const r = await fetch(u, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`provider answered HTTP ${r.status}`);
  return r.json();
}

async function tmdbFindRaw(key, imdbId) {
  const u = new URL(`https://api.themoviedb.org/3/find/${imdbId}`);
  u.searchParams.set("external_source", "imdb_id");
  const headers = { accept: "application/json" };
  if (key.length > 40) headers.authorization = `Bearer ${key}`; // v4 read access token
  else u.searchParams.set("api_key", key); // v3 key
  const r = await fetch(u, { headers, signal: AbortSignal.timeout(15e3) });
  if (!r.ok) throw new Error(`TMDB answered HTTP ${r.status}`);
  const j = await r.json();
  return { movie: j.movie_results?.[0]?.id ?? null, tv: j.tv_results?.[0]?.id ?? null };
}

async function tmdbFind(imdbId) {
  const c = findCache.get(imdbId);
  if (c && Date.now() - c.t < DAY) return c;
  const v = { t: Date.now(), ...(await tmdbFindRaw(settings.tmdbKey, imdbId)) };
  if (findCache.size >= 5000) findCache.delete(findCache.keys().next().value);
  findCache.set(imdbId, v);
  return v;
}

async function episodesOf(seriesId) {
  const c = seriesCache.get(seriesId);
  if (c && Date.now() - c.t < 6 * HOUR) return c.eps;
  const info = await xtream(settings, { action: "get_series_info", series_id: seriesId }, 20e3);
  const groups = Array.isArray(info?.episodes)
    ? info.episodes.map((g, i) => [String(i + 1), g])
    : Object.entries(info?.episodes || {});
  const eps = {};
  for (const [key, list] of groups) {
    for (const e of Array.isArray(list) ? list : []) {
      const s = Number(e.season ?? key), n = Number(e.episode_num);
      if (Number.isFinite(s) && Number.isFinite(n) && e.id != null) eps[`${s}:${n}`] ||= [e.id, e.container_extension || "mp4"];
    }
  }
  if (seriesCache.size >= 500) seriesCache.delete(seriesCache.keys().next().value);
  seriesCache.set(seriesId, { t: Date.now(), eps });
  return eps;
}

// ---------- refresh ----------
async function refresh(reason) {
  if (refreshing || !configured()) return;
  refreshing = true;
  state.lastAttempt = Date.now();
  const t0 = Date.now();
  log(`refresh started (${reason})`);
  try {
    const vod = await xtream(settings, { action: "get_vod_streams" });
    const ser = await xtream(settings, { action: "get_series" });
    if (!Array.isArray(vod) || !Array.isArray(ser)) throw new Error("provider sent an unexpected answer (login rejected or account expired?)");
    // The provider sometimes sends an empty list for one call; never let that wipe a working library.
    const prev = index?.counts;
    if ((!vod.length && !ser.length) || (!vod.length && prev?.movieCopies) || (!ser.length && prev?.seriesCopies))
      throw new Error(`provider sent an empty ${!vod.length && !ser.length ? "movie and series" : !vod.length ? "movie" : "series"} list; kept the previous one`);

    const next = { builtAt: Date.now(), movies: {}, series: {}, tags: {}, counts: {} };
    let movieNoTmdb = 0, seriesNoTmdb = 0;
    for (const v of vod) {
      const k = keyOf(v.tmdb ?? v.tmdb_id);
      if (!k) { movieNoTmdb++; continue; }
      const tag = tagOf(v.name);
      (next.tags[tag] ||= [0, 0])[0]++;
      (next.movies[k] ||= []).push([v.stream_id, v.container_extension || "mp4", String(v.name || "").trim(), tag]);
    }
    for (const s of ser) {
      const k = keyOf(s.tmdb ?? s.tmdb_id);
      if (!k) { seriesNoTmdb++; continue; }
      const tag = tagOf(s.name);
      (next.tags[tag] ||= [0, 0])[1]++;
      (next.series[k] ||= []).push([s.series_id, String(s.name || "").trim(), tag]);
    }
    next.counts = {
      movieCopies: vod.length - movieNoTmdb, movieTitles: Object.keys(next.movies).length, movieNoTmdb,
      seriesCopies: ser.length - seriesNoTmdb, seriesTitles: Object.keys(next.series).length, seriesNoTmdb,
    };
    await writeJson(FILES.index, next);
    setIndex(next);
    seriesCache.clear();
    state.lastSuccess = Date.now();
    state.lastError = null;
    const c = next.counts;
    log(`refresh done in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${c.movieTitles} movies (${c.movieCopies} copies), ${c.seriesTitles} series (${c.seriesCopies} copies)`);
  } catch (e) {
    state.lastError = errMsg(e);
    log(`refresh failed: ${state.lastError}`);
  } finally {
    refreshing = false;
    await writeJson(FILES.state, state).catch((e) => log(`could not save state: ${errMsg(e)}`));
  }
}

function nextDue() {
  if (!configured() || settings.interval === "never") return null;
  const last = state.lastAttempt;
  if (!last) return Date.now();
  if (state.lastError || settings.interval === "hourly") return last + HOUR; // failed refreshes retry hourly
  const days = { daily: 1, weekly: 7, monthly: 30 }[settings.interval] || 1;
  const from = last + (days - 1) * DAY;
  const d = new Date(from);
  d.setHours(REFRESH_HOUR, 0, 0, 0);
  if (d.getTime() <= from) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ---------- Stremio ----------
const MANIFEST = {
  id: "local.xtream.vod",
  version: "1.0.0",
  name: "Xtream VOD",
  description: "Movies and series from your Xtream account, as stream sources on Stremio's own title pages.",
  resources: ["stream"],
  types: ["movie", "series"],
  idPrefixes: ["tt"],
  catalogs: [],
  behaviorHints: { configurable: true },
};

function streamObj(tag, name, ext, url, bingeGroup) {
  // Only "description": Stremio's core treats "title" as an alias of it, and sending both
  // makes it reject the whole response ("duplicate field `description`").
  return {
    name: `Xtream\n${tag}`,
    description: `${name}\n${String(ext).toUpperCase()}`,
    url,
    behaviorHints: { notWebReady: true, ...(bingeGroup ? { bingeGroup } : {}) },
  };
}

async function streamsFor(type, id) {
  if (!index || !configured()) return [];
  const [imdbId, season, episode] = id.split(":");
  if (!/^tt\d+$/.test(imdbId)) return [];
  let found = {};
  try { found = await tmdbFind(imdbId); } catch (e) { log(`TMDB lookup ${imdbId}: ${errMsg(e)}`); } // IMDb-keyed copies still work
  const copies = (map, tmdbId) => [...((tmdbId && map[tmdbId]) || []), ...(map[imdbId] || [])];
  const keep = settings.tags.length ? new Set(settings.tags) : null;
  const base = settings.server.replace(/\/+$/, "");
  const cred = `${encodeURIComponent(settings.username)}/${encodeURIComponent(settings.password)}`;
  const rank = (tag) => tagRank.get(tag) ?? 1e9;
  const pick = (rows, tagCol) =>
    rows.filter((r) => !keep || keep.has(r[tagCol])).sort((a, b) => rank(a[tagCol]) - rank(b[tagCol]) || a[tagCol - 1].localeCompare(b[tagCol - 1]));

  if (type === "movie") {
    const rows = pick(copies(index.movies, found.movie), 3);
    return rows.map(([sid, ext, name, tag]) => streamObj(tag, name, ext, `${base}/movie/${cred}/${sid}.${ext}`));
  }
  if (type === "series" && season && episode) {
    const rows = pick(copies(index.series, found.tv), 2);
    const key = `${Number(season)}:${Number(episode)}`;
    const out = [];
    for (let i = 0; i < rows.length; i += 6) {
      const batch = await Promise.all(
        rows.slice(i, i + 6).map(async ([sid, name, tag]) => {
          try {
            const ep = (await episodesOf(sid))[key];
            return ep ? streamObj(tag, name, ep[1], `${base}/series/${cred}/${ep[0]}.${ep[1]}`, `xtream-${sid}`) : null;
          } catch (e) {
            log(`series ${sid}: ${errMsg(e)}`);
            return null;
          }
        }),
      );
      out.push(...batch.filter(Boolean));
    }
    return out;
  }
  return [];
}

// ---------- settings API ----------
function publicView(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || "http";
  return {
    server: settings.server,
    username: settings.username,
    hasPassword: !!settings.password,
    hasTmdbKey: !!settings.tmdbKey,
    tags: settings.tags,
    interval: settings.interval,
    status: {
      refreshing,
      lastAttempt: state.lastAttempt || null,
      lastSuccess: state.lastSuccess || null,
      lastError: state.lastError,
      nextDue: nextDue(),
      builtAt: index?.builtAt || null,
      counts: index?.counts || null,
    },
    tagCounts: [...tagRank.keys()].map((t) => [t, ...index.tags[t]]),
    manifestUrl: `${proto}://${host}/manifest.json`,
    stremioUrl: `stremio://${host}/manifest.json`,
  };
}

// Apply submitted fields onto a copy of the settings. Blank password/key fields keep the saved ones.
function merged(body) {
  const next = { ...settings, tags: [...settings.tags] };
  if (typeof body.server === "string" && body.server.trim()) {
    let u;
    try { u = new URL(body.server.trim()); } catch { throw new Error("Provider address must look like http://host:port"); }
    if (!/^https?:$/.test(u.protocol)) throw new Error("Provider address must start with http:// or https://");
    next.server = u.origin;
    // Accept a pasted playlist link (get.php?username=…&password=…) as well as a bare address.
    if (u.searchParams.get("username")) next.username = u.searchParams.get("username");
    if (u.searchParams.get("password")) next.password = u.searchParams.get("password");
  }
  if (typeof body.username === "string" && body.username.trim()) next.username = body.username.trim();
  if (typeof body.password === "string" && body.password) next.password = body.password;
  if (typeof body.tmdbKey === "string" && body.tmdbKey.trim()) next.tmdbKey = body.tmdbKey.trim();
  if (Array.isArray(body.tags)) next.tags = body.tags.filter((t) => typeof t === "string").slice(0, 500);
  if (INTERVALS.includes(body.interval)) next.interval = body.interval;
  return next;
}

async function testConnection(cfg) {
  const out = {};
  try {
    if (!cfg.server || !cfg.username || !cfg.password) throw new Error("address, username and password are needed");
    const j = await xtream(cfg, {}, 15e3);
    const u = j?.user_info;
    if (!u || Number(u.auth) === 0) throw new Error("login rejected");
    out.provider = {
      ok: u.status === "Active",
      status: u.status,
      expires: Number(u.exp_date) ? Number(u.exp_date) * 1000 : null,
      maxConnections: Number(u.max_connections),
      activeConnections: Number(u.active_cons),
    };
  } catch (e) {
    out.provider = { ok: false, error: errMsg(e) };
  }
  try {
    if (!cfg.tmdbKey) throw new Error("no key");
    const f = await tmdbFindRaw(cfg.tmdbKey, TEST_IMDB);
    out.tmdb = f.movie === TEST_TMDB ? { ok: true } : { ok: false, error: "unexpected answer from TMDB" };
  } catch (e) {
    out.tmdb = { ok: false, error: errMsg(e) };
  }
  return out;
}

// ---------- HTTP ----------
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };

function send(res, code, body, headers = {}) {
  const isStr = typeof body === "string";
  res.writeHead(code, {
    "Content-Type": isStr ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(isStr ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      d += c;
      if (d.length > 65536) { reject(new Error("request too large")); req.destroy(); }
    });
    req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error("bad JSON")); } });
    req.on("error", reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;

  if (req.method === "OPTIONS") return send(res, 204, "", CORS);
  if (req.method === "GET" && p === "/") return send(res, 302, "", { Location: "/configure" });
  if (req.method === "GET" && p === "/configure") return send(res, 200, PAGE);
  if (req.method === "GET" && p === "/manifest.json") return send(res, 200, MANIFEST, CORS);

  const m = /^\/stream\/(movie|series)\/([^/]+)\.json$/.exec(p);
  if (req.method === "GET" && m) {
    try {
      const streams = await streamsFor(m[1], decodeURIComponent(m[2]));
      res.streamCount = streams.length;
      return send(res, 200, { streams }, CORS);
    } catch (e) {
      log(`stream ${m[1]} ${m[2]}: ${errMsg(e)}`);
      return send(res, 200, { streams: [] }, CORS);
    }
  }

  if (p.startsWith("/api/")) {
    if (req.method === "GET" && p === "/api/settings") return send(res, 200, publicView(req));
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
    // JSON only: a plain cross-site form cannot send this content type, so other websites can't change settings.
    if (!String(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }

    if (p === "/api/settings") {
      let next;
      try { next = merged(body); } catch (e) { return send(res, 400, { error: e.message }); }
      const loginChanged = next.server !== settings.server || next.username !== settings.username || next.password !== settings.password;
      if (next.tmdbKey !== settings.tmdbKey) findCache.clear();
      settings = next;
      await writeJson(FILES.settings, settings);
      log("settings saved");
      if (loginChanged && configured()) { seriesCache.clear(); refresh("login changed"); }
      return send(res, 200, publicView(req));
    }
    if (p === "/api/test") {
      let cfg;
      try { cfg = merged(body); } catch (e) { return send(res, 400, { error: e.message }); }
      return send(res, 200, await testConnection(cfg));
    }
    if (p === "/api/refresh") {
      if (!configured()) return send(res, 400, { error: "Save the provider login and TMDB key first." });
      refresh("manual");
      return send(res, 200, publicView(req));
    }
  }
  return send(res, 404, { error: "not found" });
}

// ---------- settings page ----------
const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Xtream VOD · Settings</title>
<style>
  :root { color-scheme: dark; --bg:#111318; --card:#1a1d24; --line:#2a2e38; --text:#e7e9ee; --muted:#9aa1ae; --accent:#7b6cf6; --ok:#4cc38a; --bad:#ef6b6b; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 system-ui, sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 28px 18px 60px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 0 0 12px; }
  .sub { color: var(--muted); margin: 0 0 22px; }
  section { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 18px; margin-bottom: 16px; }
  label.f { display:block; margin-bottom: 12px; }
  label.f span { display:block; color: var(--muted); font-size: 13px; margin-bottom: 4px; }
  input[type=text], input[type=password], select { width: 100%; padding: 9px 10px; background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 7px; font: inherit; }
  .row { display:flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  button, a.btn { background: var(--accent); color: #fff; border: 0; border-radius: 7px; padding: 9px 14px; font: inherit; cursor: pointer; text-decoration: none; display:inline-block; }
  button.ghost { background: transparent; border: 1px solid var(--line); color: var(--text); }
  button:disabled { opacity: .55; cursor: default; }
  .muted { color: var(--muted); font-size: 13px; }
  .ok { color: var(--ok); } .bad { color: var(--bad); }
  #tags { display:grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 6px; max-height: 360px; overflow:auto; margin-top: 10px; }
  #tags label { display:flex; gap: 8px; align-items:center; padding: 5px 8px; border: 1px solid var(--line); border-radius: 6px; cursor: pointer; }
  #tags label small { margin-left:auto; color: var(--muted); font-variant-numeric: tabular-nums; }
  #status div { margin: 2px 0; }
  code { background: var(--bg); padding: 2px 6px; border-radius: 5px; word-break: break-all; }
  #saveBar { position: sticky; bottom: 0; background: linear-gradient(transparent, var(--bg) 30%); padding: 18px 0 6px; }
</style>
</head>
<body>
<main>
  <h1>Xtream VOD</h1>
  <p class="sub">Adds your Xtream movies and series as stream sources on Stremio's own title pages.</p>

  <section>
    <h2>Status</h2>
    <div id="status" class="muted">Loading…</div>
    <div class="row" style="margin-top:12px">
      <button class="ghost" id="refreshBtn">Refresh now</button>
    </div>
  </section>

  <section>
    <h2>Provider</h2>
    <label class="f"><span>Provider address (or paste your full playlist link)</span><input type="text" id="server" placeholder="http://provider.example:80" autocomplete="off"></label>
    <label class="f"><span>Username</span><input type="text" id="username" autocomplete="off"></label>
    <label class="f"><span>Password</span><input type="password" id="password" autocomplete="new-password"></label>
    <label class="f"><span>TMDB API key</span><input type="password" id="tmdbKey" autocomplete="off"></label>
    <div class="row"><button class="ghost" id="testBtn">Test connection</button><span id="testOut" class="muted"></span></div>
  </section>

  <section>
    <h2>Languages and versions</h2>
    <div class="muted">Only copies with a checked tag show up in Stremio. With nothing checked, every copy shows. Counts are titles with a TMDB ID (movies + series).</div>
    <div class="row" style="margin-top:10px"><button class="ghost" id="noneBtn">Clear all</button><span id="tagNote" class="muted"></span></div>
    <div id="tags"></div>
  </section>

  <section>
    <h2>Refresh interval</h2>
    <label class="f"><span>How often to re-download the movie and series lists (scheduled refreshes run at 3 AM; hourly runs every hour)</span>
      <select id="interval">
        <option value="never">Never (only when you press Refresh now)</option>
        <option value="monthly">Monthly</option>
        <option value="weekly">Weekly</option>
        <option value="daily">Daily</option>
        <option value="hourly">Hourly (about 140 MB per refresh)</option>
      </select>
    </label>
  </section>

  <section>
    <h2>Install in Stremio</h2>
    <div class="row"><a class="btn" id="installBtn" href="#">Install in Stremio</a><button class="ghost" id="copyBtn">Copy link</button></div>
    <p class="muted" style="margin-bottom:0">Link: <code id="manifestUrl"></code><br>Streams play in the Stremio app (desktop, Android, TV), not in Stremio's browser version.</p>
  </section>

  <div id="saveBar" class="row"><button id="saveBtn">Save settings</button><span id="saveOut" class="muted"></span></div>
</main>
<script>
const $ = (s) => document.querySelector(s);
const fmt = (n) => Number(n).toLocaleString();
const when = (t) => t ? new Date(t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—";
let data = null, shownBuiltAt = undefined, poll = null;

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
  return j;
}

function formValues() {
  return {
    server: $("#server").value, username: $("#username").value, password: $("#password").value, tmdbKey: $("#tmdbKey").value,
    tags: [...document.querySelectorAll("#tags input:checked")].map((i) => i.value),
    interval: $("#interval").value,
  };
}

function renderForm() {
  $("#server").value = data.server || "";
  $("#username").value = data.username || "";
  $("#password").value = "";
  $("#password").placeholder = data.hasPassword ? "Saved (leave blank to keep)" : "";
  $("#tmdbKey").value = "";
  $("#tmdbKey").placeholder = data.hasTmdbKey ? "Saved (leave blank to keep)" : "";
  $("#interval").value = data.interval;
  $("#manifestUrl").textContent = data.manifestUrl;
  $("#installBtn").href = data.stremioUrl;
}

function renderTags(selected) {
  const box = $("#tags");
  box.replaceChildren();
  for (const [tag, m, s] of data.tagCounts) {
    const l = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.value = tag; cb.checked = selected.includes(tag);
    const name = document.createElement("span"); name.textContent = tag;
    const count = document.createElement("small"); count.textContent = fmt(m) + " + " + fmt(s);
    l.append(cb, name, count);
    box.append(l);
  }
  const missing = selected.filter((t) => !data.tagCounts.some((x) => x[0] === t));
  $("#tagNote").textContent = !data.tagCounts.length ? "Tags appear after the first refresh." :
    missing.length ? "Saved tags not seen in the last refresh: " + missing.join(", ") : "";
}

function renderStatus() {
  const s = data.status, c = s.counts, el = $("#status");
  el.replaceChildren();
  const line = (text, cls) => { const d = document.createElement("div"); d.textContent = text; if (cls) d.className = cls; el.append(d); };
  if (s.refreshing) line("Refreshing… (about 20–30 seconds)", "ok");
  if (c) line("Library: " + fmt(c.movieTitles) + " movies (" + fmt(c.movieCopies) + " copies), " + fmt(c.seriesTitles) + " series (" + fmt(c.seriesCopies) + " copies). Without a TMDB ID, skipped: " + fmt(c.movieNoTmdb) + " movies, " + fmt(c.seriesNoTmdb) + " series.");
  else line("No library yet.");
  line("Last successful refresh: " + when(s.lastSuccess) + "   ·   Next: " + (s.nextDue ? (s.nextDue <= Date.now() ? "now" : when(s.nextDue)) : "manual only"));
  if (s.lastError) line("Last refresh failed: " + s.lastError, "bad");
  $("#refreshBtn").disabled = s.refreshing;
  if (s.refreshing && !poll) poll = setInterval(reload, 2000);
  if (!s.refreshing && poll) { clearInterval(poll); poll = null; }
}

async function reload(first) {
  try { data = await api("/api/settings"); } catch (e) { $("#status").textContent = "Could not load: " + e.message; return; }
  if (first) renderForm();
  if (first || data.status.builtAt !== shownBuiltAt) {
    const selected = first ? data.tags : formValues().tags;
    renderTags(selected);
    shownBuiltAt = data.status.builtAt;
  }
  renderStatus();
}

$("#saveBtn").onclick = async () => {
  $("#saveOut").textContent = "Saving…"; $("#saveOut").className = "muted";
  try {
    data = await api("/api/settings", formValues());
    renderForm(); renderStatus();
    $("#saveOut").textContent = "Saved."; $("#saveOut").className = "ok";
  } catch (e) { $("#saveOut").textContent = e.message; $("#saveOut").className = "bad"; }
};

$("#testBtn").onclick = async () => {
  const out = $("#testOut"); out.textContent = "Testing…"; out.className = "muted";
  try {
    const r = await api("/api/test", formValues());
    const p = r.provider, t = r.tmdb;
    const ptxt = p.ok ? "Provider OK: " + p.status + ", expires " + (p.expires ? new Date(p.expires).toLocaleDateString() : "never") + ", " + p.maxConnections + " stream(s) at a time"
                      : "Provider failed: " + (p.error || p.status);
    out.textContent = ptxt + "   ·   " + (t.ok ? "TMDB key OK" : "TMDB failed: " + t.error);
    out.className = p.ok && t.ok ? "ok" : "bad";
  } catch (e) { out.textContent = e.message; out.className = "bad"; }
};

$("#refreshBtn").onclick = async () => {
  try { data = await api("/api/refresh", {}); renderStatus(); } catch (e) { $("#saveOut").textContent = e.message; $("#saveOut").className = "bad"; }
};
$("#noneBtn").onclick = () => document.querySelectorAll("#tags input").forEach((i) => (i.checked = false));
$("#copyBtn").onclick = async () => {
  try { await navigator.clipboard.writeText(data.manifestUrl); $("#copyBtn").textContent = "Copied"; }
  catch { prompt("Copy this link:", data.manifestUrl); }
};
reload(true);
</script>
</body>
</html>`;

// ---------- start ----------
await fs.mkdir(DATA, { recursive: true, mode: 0o700 });
settings = { ...settings, ...(await readJson(FILES.settings, {})) };
state = { ...state, ...(await readJson(FILES.state, {})) };
setIndex(await readJson(FILES.index, null));
log(`Xtream VOD on port ${PORT}; library ${index ? `loaded (${index.counts.movieTitles} movies, ${index.counts.seriesTitles} series)` : "empty"}`);
http.createServer((req, res) => {
  // One line per Stremio-facing request (paths never contain credentials); settings-page traffic is not logged.
  const p = (req.url || "").split("?")[0];
  if (!p.startsWith("/api/") && p !== "/configure") {
    res.on("finish", () => log(`${req.method} ${p} -> ${res.statusCode}${res.streamCount != null ? ` (${res.streamCount} streams)` : ""} from ${req.headers["x-forwarded-for"] || req.socket.remoteAddress} origin=${req.headers.origin || "-"} ua="${String(req.headers["user-agent"] || "").slice(0, 90)}"`));
  }
  handle(req, res).catch((e) => { log(`request error: ${errMsg(e)}`); if (!res.headersSent) send(res, 500, { error: "internal error" }); });
}).listen(PORT);
if (!index && configured() && settings.interval !== "never") refresh("startup, no saved library");
setInterval(() => { const due = nextDue(); if (due && Date.now() >= due) refresh("scheduled"); }, 60e3);
