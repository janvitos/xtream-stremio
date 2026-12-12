#!/usr/bin/env node
// Xtream VOD: a Stremio addon that adds an Xtream Codes account's movies and series as
// stream sources on Stremio's own title pages (matched by IMDb ID through TMDB).
// One file, no dependencies. Settings page at /configure. Optional: ffmpeg, for quality limits.
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const PORT = Number(process.env.PORT) || 7000;
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(import.meta.dirname, "data");
const CACHE = path.join(DATA, "cache"); // relay and conversion files of the stream being played
const FFMPEG = process.env.FFMPEG || "ffmpeg", FFPROBE = process.env.FFPROBE || "ffprobe";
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
const QUALITIES = ["original", "1080", "720"]; // playback limits; "original" = the provider's link, untouched
const DEVICE_CHOICES = ["global", ...QUALITIES];

let settings = { server: "", username: "", password: "", tmdbKey: "", tags: [], interval: "daily", quality: "original", devices: {}, secret: "" };
let state = { lastAttempt: 0, lastSuccess: 0, lastError: null, seen: {} }; // seen: device address -> { ua, last }
let index = null; // { builtAt, movies: {tmdb: [[id, ext, name, tag]]}, series: {tmdb: [[id, name, tag]]}, tags: {TAG: [movies, series]}, counts }
let tagRank = new Map();
let refreshing = false;
const findCache = new Map(); // imdb id -> { t, movie, tv }
const seriesCache = new Map(); // series id -> { t, eps: {"season:episode": [episodeId, ext, mediaInfo]} }
const vodCache = new Map(); // movie copy id -> { t, mi }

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
      if (Number.isFinite(s) && Number.isFinite(n) && e.id != null) eps[`${s}:${n}`] ||= [e.id, e.container_extension || "mp4", mediaInfo(e.info)];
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
  version: "1.1.0",
  name: "Xtream VOD",
  description: "Movies and series from your Xtream account, as stream sources on Stremio's own title pages.",
  resources: ["stream"],
  types: ["movie", "series"],
  idPrefixes: ["tt"],
  catalogs: [],
  behaviorHints: { configurable: true },
};

function streamObj(tag, name, detail, url, bingeGroup) {
  // Only "description": Stremio's core treats "title" as an alias of it, and sending both
  // makes it reject the whole response ("duplicate field `description`").
  return {
    name: `Xtream\n${tag}`,
    description: detail ? `${name}\n${detail}` : name,
    url,
    behaviorHints: { notWebReady: true, ...(bingeGroup ? { bingeGroup } : {}) },
  };
}

// "4K · HDR", from the provider's details; empty when it gives none. Named by width, so cropped
// widescreen copies (1920x1040) still read as 1080p.
function videoLabel(mi) {
  if (!mi) return "";
  const res = mi.w >= 3200 ? "4K" : mi.w >= 1800 ? "1080p" : mi.w >= 1200 ? "720p" : "SD";
  const hdr = mi.dv != null ? "Dolby Vision" : /smpte2084|arib-std-b67/.test(mi.trc) ? "HDR" : "";
  return hdr ? `${res} · ${hdr}` : res;
}

// ctx: { q: "original" | "1080" | "720", base: this addon's public origin }
async function streamsFor(type, id, ctx = { q: "original" }) {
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
  // With a limit, each copy plays through this server: untouched if it already fits, converted if not.
  const limited = (k, sid, ext, mi) => {
    const L = Number(ctx.q), token = sign({ k, i: sid, e: ext, q: L });
    return fits(mi, L)
      ? { url: `${ctx.base}/p/${token}/video.${ext}`, detail: videoLabel(mi) }
      : { url: `${ctx.base}/p/${token}/index.m3u8`, detail: `Converted · up to ${L}p` };
  };

  if (type === "movie") {
    const rows = pick(copies(index.movies, found.movie), 3);
    const infos = await Promise.all(rows.map(([sid]) => vodMedia(sid)));
    if (ctx.q === "original") return rows.map(([sid, ext, name, tag], i) => streamObj(tag, name, videoLabel(infos[i]), `${base}/movie/${cred}/${sid}.${ext}`));
    return rows.map(([sid, ext, name, tag], i) => { const l = limited("movie", sid, ext, infos[i]); return streamObj(tag, name, l.detail, l.url); });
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
            if (!ep) return null;
            if (ctx.q === "original") return streamObj(tag, name, videoLabel(ep[2]), `${base}/series/${cred}/${ep[0]}.${ep[1]}`, `xtream-${sid}`);
            const l = limited("series", ep[0], ep[1], ep[2]);
            return streamObj(tag, name, l.detail, l.url, `xtream-${sid}-${ctx.q}`);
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

// ---------- playback: devices and quality limits ----------
// Stremio never says which device asks, so devices are told apart by their address on the network.
function clientIp(req) {
  const f = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (f || req.socket.remoteAddress || "").replace(/^::ffff:/, "");
}
const isLocal = (req) => !req.headers["x-forwarded-for"] && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
let seenDirty = false;
function sawDevice(ip, ua) {
  if (!ip) return;
  const prev = state.seen[ip];
  state.seen[ip] = { ua: String(ua || "").slice(0, 200), last: Date.now() };
  if (!prev || prev.ua !== state.seen[ip].ua || Date.now() - prev.last > 10 * 60e3) seenDirty = true;
}
function qualityFor(ip) {
  if (engine.state !== "ready") return "original";
  const d = settings.devices[ip];
  return d && d.quality !== "global" ? d.quality : settings.quality;
}
function appLabel(ua) {
  if (!ua) return "No app name";
  const m = /^Stremio\/([\d.]+).*?Package\/\S+\s*(.*)$/.exec(ua);
  if (m) return `Stremio ${m[1]}${m[2] ? `, ${m[2].trim().slice(0, 40)}` : ""}`;
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /Linux|X11/.test(ua) ? "Linux" : "";
  return os ? `${os} (desktop app or browser)` : ua.slice(0, 40);
}
function devicesView() {
  const ips = new Set([...Object.keys(state.seen), ...Object.keys(settings.devices)]);
  return [...ips].map((ip) => {
    const s = state.seen[ip], d = settings.devices[ip];
    return { ip, name: d?.name || "", quality: d?.quality || "global", app: s ? appLabel(s.ua) : "", last: s?.last || null };
  }).sort((a, b) => (b.last || 0) - (a.last || 0));
}
function pruneDevices() { // unnamed devices left on "Same as global" drop off after 90 days unseen
  for (const [ip, s] of Object.entries(state.seen)) if (!settings.devices[ip] && Date.now() - s.last > 90 * DAY) { delete state.seen[ip]; seenDirty = true; }
}

// What the provider says about a copy (ffprobe-style details), reduced to what decides "fits".
function mediaInfo(info) {
  const v = info?.video, a = info?.audio;
  if (!v || !Number(v.width) || !Number(v.height)) return null;
  const dv = (v.side_data_list || []).find((x) => x?.dv_profile != null);
  return { vc: v.codec_name || "", w: Number(v.width), h: Number(v.height), pix: v.pix_fmt || "", trc: v.color_transfer || "", dv: dv ? Number(dv.dv_profile) : null, ac: a?.codec_name || "" };
}
async function vodMedia(id) {
  const c = vodCache.get(id);
  if (c && Date.now() - c.t < 7 * DAY) return c.mi;
  try {
    const mi = mediaInfo((await xtream(settings, { action: "get_vod_info", vod_id: id }, 8e3))?.info);
    if (vodCache.size >= 5000) vodCache.delete(vodCache.keys().next().value);
    vodCache.set(id, { t: Date.now(), mi });
    return mi;
  } catch (e) {
    log(`movie details ${id}: ${errMsg(e)}`);
    return null;
  }
}
// A copy plays untouched only if every device can play it: H.264, 8-bit normal colour, within the
// limit, common audio. Anything else, including copies the provider gives no details for, is converted.
function fits(mi, L) {
  if (!mi || mi.vc !== "h264" || mi.dv != null) return false;
  if (/1[02]/.test(mi.pix) || ["smpte2084", "arib-std-b67"].includes(mi.trc)) return false;
  if (mi.h > L || mi.w > Math.round((L * 16) / 9)) return false;
  return !mi.ac || ["aac", "ac3", "eac3", "mp3"].includes(mi.ac);
}

// Play links carry what to play and at what limit, signed so nobody else can use this server.
const mac = (b) => crypto.createHmac("sha256", settings.secret).update(b).digest("base64url").slice(0, 22);
function sign(p) {
  const b = Buffer.from(JSON.stringify(p)).toString("base64url");
  return `${b}.${mac(b)}`;
}
function unsign(t) {
  const [b, m] = String(t).split(".");
  if (!b || !m || m.length !== 22 || !crypto.timingSafeEqual(Buffer.from(m), Buffer.from(mac(b)))) return null;
  try {
    const p = JSON.parse(Buffer.from(b, "base64url").toString());
    return ["movie", "series"].includes(p.k) && /^\w{1,8}$/.test(p.e) && [1080, 720].includes(p.q) && p.i != null ? p : null;
  } catch { return null; }
}
const providerUrl = (p) =>
  `${settings.server.replace(/\/+$/, "")}/${p.k}/${encodeURIComponent(settings.username)}/${encodeURIComponent(settings.password)}/${encodeURIComponent(p.i)}.${p.e}`;

// ---------- playback: conversion engine ----------
// Found by trying it, not by inspecting hardware: a 1-second test conversion with each method,
// graphics chip (VAAPI) first, then the processor. HDR tone mapping is tested the same way.
let engine = { state: "checking" };
const SEG = 3; // seconds per converted piece

function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    let out = "", err = "", p;
    try { p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { return resolve({ code: -1, out, err: String(e) }); }
    const t = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    p.on("error", (e) => { err += String(e); });
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
const TM_CPU = (tin, size = "") =>
  `zscale=${size}tin=${tin}:min=bt2020nc:pin=bt2020:rin=tv:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv`;
const LIBPLACEBO = (w, h, dv) =>
  `libplacebo=w=${w}:h=${h}:format=nv12:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:tonemapping=bt.2390` +
  `:downscaler=bilinear:upscaler=bilinear:peak_detect=0:dithering=none:deband=0:apply_dolbyvision=${dv ? 1 : 0}`;

async function detectEngine() {
  const ver = await run(FFMPEG, ["-hide_banner", "-version"], 15e3);
  if (ver.code !== 0) return (engine = { state: "none", reason: "ffmpeg not found" });
  if ((await run(FFPROBE, ["-hide_banner", "-version"], 15e3)).code !== 0) return (engine = { state: "none", reason: "ffprobe not found" });
  const version = ver.out.split("\n")[0].replace(/\s*Copyright.*/, "");
  const SDR = "testsrc2=s=640x360:r=24:d=1";
  const HDR = "testsrc2=s=640x360:r=24:d=0.5,format=p010le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv";
  const test = async (pre, src, vf, enc) =>
    (await run(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", ...pre, "-f", "lavfi", "-i", src, "-vf", vf, ...enc, "-f", "null", "-"], 30e3)).code === 0;
  let devs = [];
  try { devs = (await fs.readdir("/dev/dri")).filter((f) => f.startsWith("renderD")).sort().map((f) => `/dev/dri/${f}`); } catch {}
  for (const dev of devs) {
    const va = ["-init_hw_device", `vaapi=va:${dev}`];
    if (!(await test([...va, "-filter_hw_device", "va"], SDR, "format=nv12,hwupload,scale_vaapi=w=320:h=180:format=nv12", ["-c:v", "h264_vaapi"]))) continue;
    let tonemap = null;
    if (await test([...va, "-init_hw_device", "vulkan=vk@va", "-filter_hw_device", "vk"], HDR, `hwupload,${LIBPLACEBO(320, 180, 0)},hwdownload,format=nv12,hwupload=derive_device=vaapi`, ["-c:v", "h264_vaapi"])) tonemap = "libplacebo";
    else if (await test([...va, "-filter_hw_device", "va"], HDR, `${TM_CPU("smpte2084", "w=320:h=180:")},format=nv12,hwupload`, ["-c:v", "h264_vaapi"])) tonemap = "zscale";
    return (engine = { state: "ready", method: "vaapi", device: dev, tonemap, version });
  }
  if (await test([], SDR, "scale=320:180,format=yuv420p", ["-c:v", "libx264", "-preset", "veryfast"])) {
    const tonemap = (await test([], HDR, `${TM_CPU("smpte2084", "w=320:h=180:")},format=yuv420p`, ["-c:v", "libx264", "-preset", "veryfast"])) ? "zscale" : null;
    return (engine = { state: "ready", method: "cpu", tonemap, version });
  }
  return (engine = { state: "none", reason: "ffmpeg can't encode H.264 here (no working VAAPI graphics chip, no libx264)" });
}

// ---------- playback: relay ----------
// Reads the provider's file over the account's one connection, ahead of the player, into small files
// on disk, and serves any byte range from them. When a reader jumps to a part not downloaded yet,
// the one connection moves there. The provider's storage link is resolved once and reused.
const CHUNK = 8 << 20; // cache file size
const AHEAD = 1 << 30; // download this far ahead of the reader
const KEEP = 2 << 30; // above this, drop cache files far behind the reader
const SLICE = 2 << 20; // with several readers, each turn on the connection serves at least this much
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
});

class Source {
  constructor(url, dir, label) {
    Object.assign(this, { url, dir, label, loc: null, locAt: 0, size: null, ranges: [], files: new Map(), waiters: new Set(), dl: null, readPos: 0, closed: false, failures: 0 });
    this.ready = new Promise((res, rej) => { this.setReady = res; this.failReady = rej; });
    this.ready.catch(() => {});
  }
  start() { fs.mkdir(this.dir, { recursive: true }).then(() => this.pump()); }
  near(w) { return w.pos >= this.dl.start && w.pos <= this.dl.pos + (4 << 20); }
  busy(dl) { return dl.pos - dl.start < SLICE && Date.now() - (dl.served || 0) < 1000; } // a reader is using it
  have(p) { // end of the cached run starting at p, or -1
    for (const [a, b] of this.ranges) if (a <= p && p < b) return b;
    return -1;
  }
  add(a, b) {
    const r = [...this.ranges, [a, b]].sort((x, y) => x[0] - y[0]), out = [];
    for (const x of r) { const l = out.at(-1); if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else out.push([...x]); }
    this.ranges = out;
  }
  cut(a, b) { this.ranges = this.ranges.flatMap(([x, y]) => (y <= a || x >= b ? [[x, y]] : [...(x < a ? [[x, a]] : []), ...(y > b ? [[b, y]] : [])])); }
  nextGap(p) { let q = p; for (;;) { const e = this.have(q); if (e < 0) return q; q = e; } }
  file(i) {
    if (!this.files.has(i)) this.files.set(i, fs.open(path.join(this.dir, String(i)), "w+"));
    return this.files.get(i);
  }
  pump() {
    if (this.closed) return;
    if (this.retryAt > Date.now()) { // waiting after a failure: try again then, if a reader still waits
      if (!this.retryTimer) this.retryTimer = setTimeout(() => { this.retryTimer = null; if (this.waiters.size) this.pump(); }, this.retryAt - Date.now() + 10);
      return;
    }
    // Waiting readers take turns, oldest first; the download serves at least 4 MB before it moves.
    const w = this.waiters.values().next().value;
    if (w) {
      if (this.dl && (this.near(w) || this.busy(this.dl))) return;
      return void this.download(w.pos);
    }
    if (this.dl || this.failures) return; // after a failure, only a reader asking for data tries again
    const from = this.nextGap(this.readPos);
    if (this.size != null && from >= this.size) return;
    if (from - this.readPos >= AHEAD) return;
    this.download(from);
  }
  // Retries are short: a 509 ("too many connections") almost always means another device is using the
  // account, and retrying for long would fight it for the one connection.
  async fetchFrom(pos, signal) {
    let last = "", busy = 0;
    for (let attempt = 0; attempt < 5 && busy < 3; attempt++) {
      try {
        if (!this.loc || Date.now() - this.locAt > 30 * 60e3) {
          const r = await fetch(this.url, { redirect: "manual", headers: { "User-Agent": UA }, signal });
          r.body?.cancel().catch(() => {});
          const to = r.headers.get("location");
          if (r.status >= 300 && r.status < 400 && to) this.loc = new URL(to, this.url).href;
          else if (r.ok) this.loc = this.url;
          else { if (r.status === 509) busy++; throw new Error(r.status === 509 ? "the provider refused the connection (HTTP 509): another device may be using the account, or the provider's server for this copy is failing" : `provider answered HTTP ${r.status}`); }
          this.locAt = Date.now();
        }
        const r = await fetch(this.loc, { headers: { Range: `bytes=${pos}-`, "User-Agent": UA }, signal });
        if (r.status === 206 || r.status === 200) return r;
        r.body?.cancel().catch(() => {});
        if ([401, 403, 404, 410].includes(r.status)) this.loc = null; // storage link expired: ask again
        if (r.status === 509) busy++;
        throw new Error(r.status === 509 ? "the provider refused the connection (HTTP 509): another device may be using the account, or the provider's server for this copy is failing" : `provider answered HTTP ${r.status}`);
      } catch (e) {
        if (signal.aborted) throw e;
        last = errMsg(e);
      }
      await sleep(1000 * (attempt + 1), signal);
    }
    throw Object.assign(new Error(last), { busy: busy >= 3 });
  }
  async download(pos) {
    this.dl?.ac.abort();
    const dl = { start: pos, pos, ac: new AbortController() };
    this.dl = dl;
    try {
      const r = await this.fetchFrom(pos, dl.ac.signal);
      const total = r.status === 206 ? Number(/\/(\d+)/.exec(r.headers.get("content-range") || "")?.[1]) : Number(r.headers.get("content-length"));
      if (this.size == null) { if (!total) throw new Error("provider sent no file size"); this.size = total; this.setReady(total); }
      let skip = r.status === 200 ? pos : 0; // no range support: read up to pos
      if (skip) dl.pos = 0;
      for await (let buf of r.body) {
        if (this.dl !== dl) break;
        if (skip) { const n = Math.min(skip, buf.length); skip -= n; buf = buf.subarray(n); if (!buf.length) continue; dl.pos = pos; }
        await this.write(dl.pos, buf);
        this.add(dl.pos, dl.pos + buf.length);
        dl.pos += buf.length;
        this.failures = 0;
        for (const w of [...this.waiters]) if (w.check()) dl.served = Date.now();
        const w = this.waiters.values().next().value;
        if (w && !this.near(w) && !this.busy(dl)) break; // another reader's turn
        if (!w && dl.pos - this.readPos > AHEAD) break; // far enough ahead: free the connection
        if (this.have(dl.pos) > dl.pos) break; // ran into cached data
        this.evict();
      }
    } catch (e) {
      if (!dl.ac.signal.aborted) {
        this.failures++;
        this.retryAt = Date.now() + Math.min(5000, 1000 * this.failures);
        log(`relay ${this.label}: ${errMsg(e)}`);
        if (this.size == null) { this.dead = true; this.failReady(e); }
        if (e.busy || this.failures >= 3) for (const w of [...this.waiters]) w.fail(e);
        else setTimeout(() => this.pump(), Math.min(5000, 1000 * this.failures) + 10);
      }
    } finally {
      if (this.dl === dl) { this.dl = null; dl.ac.abort(); }
      setImmediate(() => this.pump());
    }
  }
  async write(pos, buf) {
    for (let off = 0; off < buf.length;) {
      const i = Math.floor((pos + off) / CHUNK), at = (pos + off) % CHUNK, n = Math.min(buf.length - off, CHUNK - at);
      await (await this.file(i)).write(buf, off, n, at);
      off += n;
    }
  }
  evict() {
    let total = 0;
    for (const [a, b] of this.ranges) total += b - a;
    if (total <= KEEP) return;
    const last = this.size ? Math.floor((this.size - 1) / CHUNK) : -1, cur = Math.floor(this.readPos / CHUNK);
    for (const i of [...this.files.keys()].filter((i) => i > 0 && i !== last && i < cur - 2).sort((a, b) => a - b)) {
      if (total <= KEEP) break;
      const a = i * CHUNK, b = a + CHUNK;
      for (const [x, y] of this.ranges) total -= Math.max(0, Math.min(y, b) - Math.max(x, a));
      this.cut(a, b);
      const fh = this.files.get(i);
      this.files.delete(i);
      fh.then((h) => h.close()).catch(() => {}).then(() => fs.rm(path.join(this.dir, String(i)), { force: true }));
    }
  }
  waitFor(p, signal) {
    return new Promise((resolve, reject) => {
      const done = (e) => { this.waiters.delete(w); clearTimeout(t); signal?.removeEventListener("abort", onAbort); e ? reject(e) : resolve(); };
      const w = { pos: p, check: () => (this.have(p) > p ? (done(), true) : false), fail: (e) => done(e) };
      const onAbort = () => done(new Error("aborted"));
      const t = setTimeout(() => done(new Error("the provider sent nothing for 60 seconds")), 60e3);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(w);
      if (this.closed) return done(new Error("closed"));
      w.check();
      this.pump();
    });
  }
  async *read(start, end, signal) { // end exclusive
    let p = start;
    while (p < end) {
      if (this.closed || signal?.aborted) return;
      this.readPos = p;
      const e = this.have(p);
      if (e > p) {
        const n = Math.min(e, end, (Math.floor(p / CHUNK) + 1) * CHUNK, p + (1 << 20)) - p;
        const buf = Buffer.allocUnsafe(n);
        const { bytesRead } = await (await this.file(Math.floor(p / CHUNK))).read(buf, 0, n, p % CHUNK);
        if (!bytesRead) throw new Error("cache read failed");
        p += bytesRead;
        yield buf.subarray(0, bytesRead);
        this.pump();
      } else await this.waitFor(p, signal);
    }
  }
  async close() {
    this.closed = true;
    this.dl?.ac.abort();
    for (const w of this.waiters) w.fail(new Error("closed"));
    this.failReady(new Error("closed"));
    await Promise.all([...this.files.values()].map((f) => f.then((h) => h.close()).catch(() => {})));
  }
}

const MIME = { mkv: "video/x-matroska", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", avi: "video/x-msvideo", ts: "video/mp2t", webm: "video/webm", flv: "video/x-flv", wmv: "video/x-ms-wmv" };
async function serveRelay(req, res, src, ext, onData) {
  let size;
  try { size = await Promise.race([src.ready, sleep(45e3).then(() => { throw new Error("no answer from the provider"); })]); }
  catch (e) { return send(res, 502, { error: errMsg(e) }); }
  let a = 0, b = size - 1, partial = false;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || "").trim());
  if (m && (m[1] || m[2])) {
    partial = true;
    if (m[1]) { a = Number(m[1]); if (m[2]) b = Math.min(Number(m[2]), size - 1); }
    else a = Math.max(0, size - Number(m[2]));
    if (a > b || a >= size) return send(res, 416, "", { "Content-Range": `bytes */${size}` });
  }
  res.writeHead(partial ? 206 : 200, {
    "Content-Type": MIME[ext] || "application/octet-stream", "Accept-Ranges": "bytes", "Content-Length": b - a + 1,
    ...(partial ? { "Content-Range": `bytes ${a}-${b}/${size}` } : {}), ...CORS,
  });
  if (req.method === "HEAD") return res.end();
  const ac = new AbortController();
  res.on("close", () => ac.abort());
  try {
    for await (const buf of src.read(a, b + 1, ac.signal)) {
      onData?.();
      if (!res.write(buf)) await new Promise((r) => { const done = () => { res.off("drain", done); res.off("close", done); r(); }; res.on("drain", done); res.on("close", done); });
      if (res.destroyed) break;
    }
    res.end();
  } catch (e) {
    if (!ac.signal.aborted) log(`relay ${src.label}: ${errMsg(e)}`);
    res.destroy();
  }
}

// ---------- playback: the one job ----------
// One play at a time (the provider allows one connection). A new play from the same device, or
// from any device once the current one has been quiet for 15 s, replaces it.
let job = null;
const IDLE = 30 * 60e3, AHEAD_SEGS = 200, BEHIND_SEGS = 200; // pieces: 10 min ahead, 10 min behind

class Job {
  constructor(p, token, ip) {
    this.p = p; this.token = token; this.key = `${p.k}:${p.i}:${p.q}`; this.device = ip; this.touched = Date.now();
    this.dir = path.join(CACHE, crypto.randomBytes(6).toString("hex"));
    this.label = `${p.k} ${p.i}`;
    this.src = new Source(providerUrl(p), path.join(this.dir, "src"), this.label);
    this.src.start();
    this.input = `http://127.0.0.1:${PORT}/p/${token}/video.${p.e}`;
  }
  touch() { this.touched = Date.now(); }
  async stop(why) {
    log(`play ${this.label}: stopped (${why})`);
    this.stopped = true;
    clearInterval(this.timer);
    this.kill();
    await this.src.close();
    await fs.rm(this.dir, { recursive: true, force: true }).catch(() => {});
  }
  kill() { if (this.ff) { this.ff.kill("SIGCONT"); this.ff.kill("SIGKILL"); this.ff = null; } }

  // --- conversion (HLS) ---
  hls() { return (this.hlsReady ||= this.prepare().catch((e) => { this.hlsReady = null; throw e; })); }
  async prepare() {
    await this.src.ready;
    const r = await run(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", this.input], 90e3);
    if (this.stopped) throw new Error("stopped");
    let info;
    try { info = JSON.parse(r.out); } catch { throw new Error(`could not read the file (${r.err.trim().split("\n").at(-1) || "ffprobe failed"})`); }
    const v = (info.streams || []).find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
    const duration = Number(info.format?.duration) || Number(v?.duration);
    if (!v || !duration) throw new Error("the file has no video or no running time");
    const audio = (info.streams || []).filter((s) => s.codec_type === "audio");
    const L = this.p.q, dvRec = (v.side_data_list || []).find((x) => x?.dv_profile != null);
    const sm = /^(\d+):(\d+)$/.exec(v.sample_aspect_ratio || ""), sar = sm && Number(sm[1]) && Number(sm[2]) ? Number(sm[1]) / Number(sm[2]) : 1;
    const dw = v.width * sar, f = Math.min(1, Math.round((L * 16) / 9) / dw, L / v.height);
    const even = (x) => Math.max(2, Math.round(x / 2) * 2);
    const dv5 = !!dvRec && (Number(dvRec.dv_profile) === 5 || Number(dvRec.dv_bl_signal_compatibility_id) === 0);
    const trc = v.color_transfer || "";
    this.m = {
      duration, w: even(dw * f), h: even(v.height * f), dv5,
      hdr: dv5 || ["smpte2084", "arib-std-b67"].includes(trc), tin: trc === "arib-std-b67" ? "arib-std-b67" : "smpte2084",
      audio: audio.map((a, i) => ({ i, ch: Math.min(6, Number(a.channels) || 2), lang: a.tags?.language || "", title: a.tags?.title || "", def: !!a.disposition?.default })),
      segs: Math.max(1, Math.ceil(duration / SEG - 1e-6)), src: `${v.codec_name} ${v.width}x${v.height}${dvRec ? ` DV${dvRec.dv_profile}` : ""}${trc ? ` ${trc}` : ""}`,
    };
    for (const d of this.variants()) await fs.mkdir(path.join(this.dir, d), { recursive: true });
    if (this.stopped) throw new Error("stopped");
    log(`play ${this.label}: converting ${this.m.src} to ${this.m.w}x${this.m.h}${this.m.hdr ? ` (HDR to normal colour, ${engine.tonemap || "no tone mapping"})` : ""}, ${this.m.audio.length} audio track(s)`);
    this.produced = -1; this.lastReq = 0;
    this.timer = setInterval(() => this.housekeep(), 2000);
    this.startFf(0);
  }
  variants() { return ["v", ...this.m.audio.map((a) => `a${a.i}`)]; }
  master() {
    const m = this.m, q = (s) => String(s).replace(/["\n]/g, "'");
    const def = Math.max(0, m.audio.findIndex((a) => a.def)), names = new Set();
    const lines = ["#EXTM3U", "#EXT-X-VERSION:4", "#EXT-X-INDEPENDENT-SEGMENTS"];
    for (const a of m.audio) {
      let name = a.title || a.lang || `Audio ${a.i + 1}`;
      if (names.has(name)) name = `${name} (${a.i + 1})`;
      names.add(name);
      const lang = a.lang && a.lang !== "und" ? `,LANGUAGE="${q(a.lang)}"` : "";
      lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="${q(name)}"${lang},DEFAULT=${a.i === def ? "YES" : "NO"},AUTOSELECT=YES,CHANNELS="${a.ch}",URI="a${a.i}.m3u8"`);
    }
    const kbps = this.bitrate().max;
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${(kbps + 400) * 1000},RESOLUTION=${m.w}x${m.h},CODECS="avc1.640028${m.audio.length ? ",mp4a.40.2" : ""}"${m.audio.length ? ',AUDIO="aud"' : ""}`, "v.m3u8");
    return lines.join("\n") + "\n";
  }
  playlist(variant) {
    const m = this.m, lines = ["#EXTM3U", "#EXT-X-VERSION:4", `#EXT-X-TARGETDURATION:${SEG}`, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD"];
    for (let n = 0; n < m.segs; n++) lines.push(`#EXTINF:${(n < m.segs - 1 ? SEG : m.duration - SEG * n).toFixed(3)},`, `${variant}/${n}.ts`);
    lines.push("#EXT-X-ENDLIST");
    return lines.join("\n") + "\n";
  }
  bitrate() { // kbit/s, lowered for pictures smaller than the limit
    const L = this.p.q, full = L >= 1080 ? 8000 : 4000;
    const v = Math.round(full * Math.max(0.35, Math.min(1, (this.m.w * this.m.h) / (Math.round((L * 16) / 9) * L))));
    return { v, max: Math.round(v * 1.5), buf: v * 2 };
  }
  ffArgs(n) {
    const m = this.m, e = engine, ss = n * SEG, br = this.bitrate();
    const a = ["-hide_banner", "-nostdin", "-loglevel", "error", "-progress", "pipe:1", "-stats_period", "2"];
    let vf;
    if (e.method === "vaapi") {
      a.push("-init_hw_device", `vaapi=va:${e.device}`);
      if (m.hdr && e.tonemap === "libplacebo") {
        a.push("-init_hw_device", "vulkan=vk@va", "-filter_hw_device", "vk", "-hwaccel", "vulkan", "-hwaccel_device", "vk", "-hwaccel_output_format", "vulkan");
        vf = `hwupload,${LIBPLACEBO(m.w, m.h, m.dv5)},hwdownload,format=nv12,hwupload=derive_device=vaapi,setsar=1`;
      } else {
        a.push("-filter_hw_device", "va", "-hwaccel", "vaapi", "-hwaccel_device", "va", "-hwaccel_output_format", "vaapi");
        vf = m.hdr && e.tonemap === "zscale"
          ? `format=p010le|vaapi,hwupload,scale_vaapi=w=${m.w}:h=${m.h}:format=p010,hwdownload,format=p010le,${TM_CPU(m.tin)},format=nv12,hwupload,setsar=1`
          : `format=nv12|vaapi,hwupload,scale_vaapi=w=${m.w}:h=${m.h}:format=nv12,setsar=1`;
      }
    } else {
      vf = m.hdr && e.tonemap ? `${TM_CPU(m.tin, `w=${m.w}:h=${m.h}:`)},format=yuv420p,setsar=1` : `scale=${m.w}:${m.h},format=yuv420p,setsar=1`;
    }
    a.push("-rw_timeout", "90000000", "-ss", String(ss), "-i", this.input, "-map", "0:V:0");
    for (const x of m.audio) a.push("-map", `0:a:${x.i}`);
    a.push("-vf", vf);
    if (e.method === "vaapi") a.push("-c:v", "h264_vaapi", "-profile:v", "high", "-rc_mode", "VBR");
    else a.push("-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high");
    a.push("-b:v", `${br.v}k`, "-maxrate", `${br.max}k`, "-bufsize", `${br.buf}k`, "-force_key_frames", `expr:gte(t,n_forced*${SEG})`);
    if (m.audio.length) {
      a.push("-c:a", "aac");
      for (const x of m.audio) a.push(`-ac:a:${x.i}`, String(x.ch), `-b:a:${x.i}`, x.ch > 2 ? "384k" : "192k");
    }
    const map = ["v:0,agroup:aud,name:v", ...m.audio.map((x) => `a:${x.i},agroup:aud,name:a${x.i}`)].join(" ");
    a.push("-output_ts_offset", String(ss), "-max_muxing_queue_size", "4096",
      "-f", "hls", "-hls_time", String(SEG), "-hls_playlist_type", "vod", "-hls_flags", "temp_file+independent_segments",
      "-start_number", String(n), "-hls_segment_filename", path.join(this.dir, "%v", "%d.ts"),
      "-master_pl_name", "ffmpeg.m3u8", "-var_stream_map", map, path.join(this.dir, "%v", "ffmpeg.m3u8"));
    return a;
  }
  startFf(n) {
    this.kill();
    const ff = spawn(FFMPEG, this.ffArgs(n), { stdio: ["ignore", "pipe", "pipe"] });
    Object.assign(this, { ff, ffStart: n, produced: n - 1, paused: false, ffStartedAt: Date.now() });
    let err = "";
    ff.stdout.on("data", (d) => {
      const sp = /speed=\s*([\d.]+)x/.exec(String(d).split("\n").filter((l) => l.startsWith("speed=")).at(-1) || "");
      if (sp && Number(sp[1]) > 0) { this.speed = Number(sp[1]); engine.lastSpeed = { x: this.speed, at: Date.now() }; }
    });
    ff.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    ff.on("error", (e) => (err += String(e)));
    ff.on("close", (code, sig) => {
      if (this.ff === ff) this.ff = null;
      if (code && !sig && !this.stopped) {
        this.ffFail = { n, at: Date.now() };
        log(`play ${this.label}: conversion failed at ${fmtTime(n * SEG)}: ${scrub(err.trim().split("\n").at(-1) || `exit ${code}`)}`);
      }
    });
    if (n > 0) log(`play ${this.label}: conversion restarted at ${fmtTime(n * SEG)}`);
  }
  async have(variant, n) { try { await fs.access(path.join(this.dir, variant, `${n}.ts`)); return true; } catch { return false; } }
  async housekeep() {
    if (!this.m || this.stopped) return;
    while (this.produced + 1 < this.m.segs && (await this.have("v", this.produced + 1))) this.produced++;
    // Hold the conversion 10 minutes ahead of the player; keep 10 minutes behind it on disk.
    if (this.ff && !this.paused && this.produced - this.lastReq > AHEAD_SEGS) { this.ff.kill("SIGSTOP"); this.paused = true; }
    if (this.ff && this.paused && this.produced - this.lastReq < AHEAD_SEGS - 50) { this.ff.kill("SIGCONT"); this.paused = false; }
    const upTo = this.lastReq - BEHIND_SEGS;
    for (let n = Math.max(0, this.cleaned ?? 0); n < upTo; n++)
      for (const d of this.variants()) await fs.rm(path.join(this.dir, d, `${n}.ts`), { force: true });
    if (upTo > (this.cleaned ?? 0)) this.cleaned = upTo;
  }
  async segment(res, variant, n) {
    const m = this.m;
    if (!this.variants().includes(variant) || !(n >= 0 && n < m.segs)) return send(res, 404, { error: "no such piece" });
    if (variant === "v") { this.lastReq = n; if ((this.cleaned ?? 0) > n) this.cleaned = Math.max(0, n - BEHIND_SEGS); }
    const file = path.join(this.dir, variant, `${n}.ts`), until = Date.now() + 60e3;
    for (;;) {
      if (this.stopped) return send(res, 410, { error: "stopped" });
      try {
        const data = await fs.readFile(file);
        return res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": data.length, "Cache-Control": "no-store", ...CORS }).end(data);
      } catch {}
      await this.housekeep();
      if (this.paused && this.produced - n < AHEAD_SEGS - 50) { this.ff?.kill("SIGCONT"); this.paused = false; }
      const failedHere = this.ffFail && this.ffFail.n === n && Date.now() - this.ffFail.at < 10e3;
      if (failedHere && !this.ff) return send(res, 502, { error: "conversion failed" });
      // Only video requests move the conversion (audio pieces come out alongside the video ones).
      const far = !this.ff ? !failedHere : variant === "v" && (n < this.ffStart || n > this.produced + 8);
      if (far && (!this.ff || Date.now() - this.ffStartedAt > 1000)) this.startFf(n);
      if (Date.now() > until) return send(res, 504, { error: "conversion too slow" });
      await sleep(150);
    }
  }
}
const fmtTime = (s) => `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

async function servePlay(req, res, token, rest) {
  const p = unsign(token);
  if (!p) return send(res, 403, { error: "invalid link" });
  const local = isLocal(req), ip = clientIp(req), key = `${p.k}:${p.i}:${p.q}`;
  if (!job || job.key !== key || job.src.dead) {
    if (local) return send(res, 410, { error: "stopped" }); // a conversion of an earlier play
    if (job && job.device !== ip && Date.now() - job.touched < 15e3)
      return send(res, 503, { error: "Another device is playing. This server plays one stream at a time." });
    const old = job;
    job = new Job(p, token, ip);
    log(`play ${job.label}: ${/^video\./.test(rest) ? "untouched" : "converted"}, up to ${p.q}p, for ${ip}`);
    if (old) await old.stop("replaced");
  }
  const j = job;
  if (!local) j.touch();
  if (rest === `video.${p.e}`) return serveRelay(req, res, j.src, p.e, local ? null : () => j.touch());
  const hdr = { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store", ...CORS };
  try { await j.hls(); } catch (e) { log(`play ${j.label}: ${errMsg(e)}`); return send(res, 502, { error: errMsg(e) }); }
  if (rest === "index.m3u8") return res.writeHead(200, hdr).end(j.master());
  let m = /^(v|a\d+)\.m3u8$/.exec(rest);
  if (m && j.variants().includes(m[1])) return res.writeHead(200, hdr).end(j.playlist(m[1]));
  m = /^(v|a\d+)\/(\d+)\.ts$/.exec(rest);
  if (m) return j.segment(res, m[1], Number(m[2]));
  return send(res, 404, { error: "not found" });
}

// ---------- settings API ----------
const publicHost = (req) => req.headers["x-forwarded-host"] || req.headers.host;
const publicOrigin = (req) => `${req.headers["x-forwarded-proto"] || "http"}://${publicHost(req)}`;

function publicView(req) {
  const host = publicHost(req);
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
    playback: {
      engine: { state: engine.state, method: engine.method, device: engine.device, tonemap: engine.tonemap, reason: engine.reason, lastSpeed: engine.lastSpeed || null },
      quality: settings.quality,
      devices: devicesView(),
      you: clientIp(req),
    },
    manifestUrl: `${publicOrigin(req)}/manifest.json`,
    stremioUrl: `stremio://${host}/manifest.json`,
  };
}

// Apply submitted fields onto a copy of the settings. Blank password/key fields keep the saved ones.
function merged(body) {
  const next = { ...settings, tags: [...settings.tags], devices: { ...settings.devices } };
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
  if (QUALITIES.includes(body.quality)) next.quality = body.quality;
  if (Array.isArray(body.devices)) {
    next.devices = { ...settings.devices };
    for (const d of body.devices.slice(0, 500)) {
      if (typeof d?.ip !== "string" || !d.ip) continue;
      const name = String(d.name ?? "").trim().slice(0, 40), quality = DEVICE_CHOICES.includes(d.quality) ? d.quality : "global";
      if (!name && quality === "global") delete next.devices[d.ip];
      else next.devices[d.ip] = { name, quality };
    }
  }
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
      const ip = clientIp(req);
      sawDevice(ip, req.headers["user-agent"]);
      const streams = await streamsFor(m[1], decodeURIComponent(m[2]), { q: qualityFor(ip), base: publicOrigin(req) });
      res.streamCount = streams.length;
      return send(res, 200, { streams }, CORS);
    } catch (e) {
      log(`stream ${m[1]} ${m[2]}: ${errMsg(e)}`);
      return send(res, 200, { streams: [] }, CORS);
    }
  }

  const pm = /^\/p\/([^/]+)\/(.+)$/.exec(p);
  if (pm && (req.method === "GET" || req.method === "HEAD")) return servePlay(req, res, pm[1], pm[2]);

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
    if (p === "/api/forget") {
      const ip = String(body.ip || "");
      delete state.seen[ip];
      if (settings.devices[ip]) { delete settings.devices[ip]; await writeJson(FILES.settings, settings); }
      await writeJson(FILES.state, state);
      return send(res, 200, publicView(req));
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
  h3 { font-size: 14px; margin: 18px 0 4px; }
  .note { margin: 6px 0 0; }
  .dev { border: 1px solid var(--line); border-radius: 8px; padding: 10px; margin-top: 8px; }
  .devMain { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .devMain input { flex: 3 1 220px; width: auto; min-width: 0; }
  .devMain select { flex: 1 1 150px; width: auto; min-width: 0; }
  .devMain button { flex: 0 0 auto; }
  .devMeta { margin-top: 6px; }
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
    <h2>Playback</h2>
    <div id="engine" class="muted">Checking ffmpeg…</div>
    <div id="pbBody" hidden>
      <label class="f" style="margin:12px 0 0"><span>Quality for all devices</span>
        <select id="quality"><option value="original">Original</option><option value="1080">Up to 1080p</option><option value="720">Up to 720p</option></select>
      </label>
      <p class="muted note">Original sends the provider's file straight to the device, as before. With a limit, copies above it, or in a format some devices can't play (HEVC, HDR, Dolby Vision, DTS audio), are converted by this server. The others play untouched through this server, which reads ahead to smooth out slow moments. One stream at a time.</p>
      <h3>Devices</h3>
      <p class="muted note">Devices appear here after they open a title in Stremio, recognised by their address on your network. Give one its own choice to override the quality for all devices.</p>
      <div id="devices"></div>
    </div>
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
    quality: $("#quality").value,
    devices: [...document.querySelectorAll("#devices .dev")].map((d) => ({ ip: d.dataset.ip, name: d.querySelector("input").value, quality: d.querySelector("select").value })),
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
  $("#quality").value = data.playback.quality;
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

const QLABEL = { global: "Same as global", original: "Original", "1080": "Up to 1080p", "720": "Up to 720p" };
function renderEngine() {
  const e = data.playback.engine, el = $("#engine");
  if (e.state === "checking") { el.textContent = "Checking ffmpeg…"; setTimeout(() => reload(), 1500); }
  else if (e.state === "none") el.textContent = "Quality limits need ffmpeg, which isn't usable here (" + e.reason + "). See the README; the add-on works as before.";
  else el.textContent = "Conversion: " + (e.method === "vaapi" ? "graphics chip (VAAPI, " + e.device + ")" : "processor (libx264)") +
    "   ·   HDR to normal colour: " + (e.tonemap || "not available") +
    (e.lastSpeed ? "   ·   Latest conversion: " + e.lastSpeed.x.toFixed(1) + "× real time (" + when(e.lastSpeed.at) + ")" : "");
  $("#pbBody").hidden = e.state !== "ready";
}
function renderDevices() {
  const box = $("#devices");
  box.replaceChildren();
  if (!data.playback.devices.length) { const p = document.createElement("p"); p.className = "muted note"; p.textContent = "No devices yet."; box.append(p); return; }
  for (const d of data.playback.devices) {
    const row = document.createElement("div"); row.className = "dev"; row.dataset.ip = d.ip;
    const main = document.createElement("div"); main.className = "devMain";
    const name = document.createElement("input"); name.type = "text"; name.maxLength = 40; name.value = d.name; name.placeholder = "Name this device"; name.setAttribute("aria-label", "Device name");
    const sel = document.createElement("select"); sel.setAttribute("aria-label", "Quality for this device");
    for (const [v, t] of Object.entries(QLABEL)) { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.append(o); }
    sel.value = d.quality;
    const forget = document.createElement("button"); forget.className = "ghost"; forget.type = "button"; forget.textContent = "Forget";
    forget.onclick = async () => { forget.disabled = true; try { await api("/api/forget", { ip: d.ip }); row.remove(); } catch (e) { forget.disabled = false; $("#saveOut").textContent = e.message; $("#saveOut").className = "bad"; } };
    main.append(name, sel, forget);
    const meta = document.createElement("div"); meta.className = "muted devMeta";
    meta.textContent = [d.ip + (d.ip === data.playback.you ? " (this browser)" : ""), d.app, d.last ? "last seen " + when(d.last) : ""].filter(Boolean).join("  ·  ");
    row.append(main, meta);
    box.append(row);
  }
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
  if (first) { renderForm(); renderDevices(); }
  renderEngine();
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
if (!settings.secret) { settings.secret = crypto.randomBytes(32).toString("hex"); await writeJson(FILES.settings, settings); }
await fs.rm(CACHE, { recursive: true, force: true });
await fs.mkdir(CACHE, { recursive: true, mode: 0o700 });
detectEngine().then((e) => log(e.state === "ready"
  ? `conversion: ${e.method === "vaapi" ? `graphics chip (VAAPI, ${e.device})` : "processor (libx264)"}, HDR tone mapping: ${e.tonemap || "none"}; ${e.version}`
  : `conversion not available: ${e.reason}`));
setIndex(await readJson(FILES.index, null));
log(`Xtream VOD on port ${PORT}; library ${index ? `loaded (${index.counts.movieTitles} movies, ${index.counts.seriesTitles} series)` : "empty"}`);
http.createServer((req, res) => {
  // One line per Stremio-facing request (paths never contain credentials); settings-page traffic is not logged.
  const p = (req.url || "").split("?")[0];
  if (!p.startsWith("/api/") && !p.startsWith("/p/") && p !== "/configure") {
    res.on("finish", () => log(`${req.method} ${p} -> ${res.statusCode}${res.streamCount != null ? ` (${res.streamCount} streams)` : ""} from ${req.headers["x-forwarded-for"] || req.socket.remoteAddress} origin=${req.headers.origin || "-"} ua="${String(req.headers["user-agent"] || "").slice(0, 90)}"`));
  }
  handle(req, res).catch((e) => { log(`request error: ${errMsg(e)}`); if (!res.headersSent) send(res, 500, { error: "internal error" }); });
}).listen(PORT);
if (!index && configured() && settings.interval !== "never") refresh("startup, no saved library");
setInterval(() => {
  const due = nextDue();
  if (due && Date.now() >= due) refresh("scheduled");
  if (job && Date.now() - job.touched > IDLE) { const j = job; job = null; j.stop("idle for 30 minutes"); }
  pruneDevices();
  if (seenDirty) { seenDirty = false; writeJson(FILES.state, state).catch((e) => log(`could not save state: ${errMsg(e)}`)); }
}, 60e3);
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, async () => { await job?.stop("shutting down").catch(() => {}); process.exit(0); });
