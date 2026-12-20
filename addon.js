'use strict';
/*
 * PK Dramas (YouTube) - a Stremio/Nuvio stream addon.
 * Works with any catalogue (AIOMetadata, TMDB, Cinemeta): when Nuvio asks for streams of a
 * series, this addon checks on TMDB that it is Pakistani, finds the episode on the official
 * channels on YouTube and returns it as a YouTube stream. Non-Pakistani titles get no streams.
 * Keys live only inside the install link (base64) - nothing is stored server-side.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 7000;
const CACHE_FILE = path.join(process.env.DATA_DIR || __dirname, 'cache.json');
const TMDB = 'https://api.themoviedb.org/3';
const H = 3600e3, D = 24 * H;
const MIN_EPISODE_SECS = 15 * 60;

// Matched against the YouTube channel name (lowercase, substring). Extendable per install link.
const DEFAULT_CHANNELS = [
  'hum tv', 'ary digital', 'ary zindagi', 'geo entertainment', 'har pal geo', 'green entertainment',
  'express entertainment', 'a-plus', 'aplus', 'tv one', 'urdu 1', 'hum sitaray', 'geo tv', 'multiverse entertainment', 'green tv', 'express tv', 'ptv', 'aur life',
];

/* ---------- cache (memory + optional file) ---------- */
const cache = new Map();
try { for (const [k, e] of Object.entries(JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')))) cache.set(k, e); } catch {}
let saveTimer;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(cache))); } catch {}
  }, 5000);
}
let bypass = false; // set only while serving a /debug request
function cget(k) {
  if (bypass) return undefined;
  const e = cache.get(k);
  if (!e) return undefined;
  if (e.exp < Date.now()) { cache.delete(k); return undefined; }
  return e.v;
}
function cset(k, v, ttl) { cache.set(k, { v, exp: Date.now() + ttl }); persist(); return v; }

/* ---------- helpers ---------- */
async function getJSON(url, headers = {}) {
  const r = await fetch(url, { headers: { 'user-agent': 'pk-drama-addon', ...headers } });
  const t = await r.text();
  if (!r.ok) { const e = new Error(`HTTP ${r.status} ${t.slice(0, 200)}`); e.status = r.status; throw e; }
  return JSON.parse(t);
}
function yt(endpoint, params, key) {
  const u = new URL('https://www.googleapis.com/youtube/v3/' + endpoint);
  for (const [k, v] of Object.entries({ ...params, key })) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  return getJSON(u);
}
const norm = s => String(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const decode = s => s.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const isLatin = s => !/[^\u0000-\u024F]/.test(s);
const chanOk = (name, chans) => { const n = String(name || '').toLowerCase(); return chans.some(c => n.includes(c)); };
const sq = s => norm(s).replace(/(.)\1+/g, '$1'); // collapse doubled letters: Tann Mann == Tan Man
const flat = s => sq(s).replace(/ /g, '');
function titleMatch(videoTitle, titles) {
  const v = ' ' + sq(videoTitle) + ' ', vf = flat(videoTitle);
  return titles.some(t => {
    const n = sq(t);
    if (!n) return false;
    if (v.includes(' ' + n + ' ')) return true;
    const f = flat(t); // ignore spacing too: "Neelo Neel" == "Neel o Neel" (only for names of 8+ letters)
    return f.length >= 8 && vf.includes(f);
  });
}
const BAD = /\b(teaser|promo|ost|trailer|bts|behind the scenes|making of|best scenes|sneak peek|reaction|review|song|clip|interview|recap|shorts?|title track)\b/i;
function epNum(t) {
  const m = t.match(/\b(?:episode|epi|ep)\.?\s*[-#:]?\s*0*(\d{1,3})\b/i);
  return m ? +m[1] : null;
}
function seasonNum(t) {
  const m = t.match(/\bseason\s*0*(\d{1,2})\b/i) || t.match(/\bS0*(\d{1,2})\b/);
  return m ? +m[1] : null;
}
function isoSecs(d) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || '');
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}

// Accepts either a v3 API key (32 chars) or a v4 Read Access Token (long JWT starting "eyJ")
function tmdb(pathAndQuery, key) {
  const k = String(key).trim();
  if (k.length > 40) return getJSON(TMDB + pathAndQuery, { authorization: 'Bearer ' + k });
  return getJSON(TMDB + pathAndQuery + (pathAndQuery.includes('?') ? '&' : '?') + 'api_key=' + k);
}

/* ---------- TMDB: is it a Pakistani show, and what is it called ---------- */
function parseId(raw) {
  const p = decodeURIComponent(raw).split(':');
  const season = +p[p[0] === 'tmdb' ? 2 : 1], episode = +p[p[0] === 'tmdb' ? 3 : 2];
  if (!(season >= 0) || !(episode > 0)) return null;
  if (/^tt\d+$/.test(p[0])) return { imdb: p[0], season, episode };
  if (p[0] === 'tmdb' && /^\d+$/.test(p[1])) return { tmdb: p[1], season, episode };
  return null;
}
// When TMDB has no show for an IMDb id (common for brand-new shows), find the show's name from other
// sources, then match it on TMDB by name. Returns { id } | { info } | null (= not Pakistani).
const baseUrl = m => { m = String(m || '').trim().replace(/\/manifest\.json$/, '').replace(/\/+$/, ''); return /^https:\/\//.test(m) ? m : ''; };
async function nameFor(imdb, metaBase) {
  const tries = [];
  if (metaBase) tries.push(async () => (await getJSON(`${metaBase}/meta/series/${imdb}.json`)).meta); // your catalogue addon (AIOMetadata)
  tries.push(async () => (await getJSON(`https://v3-cinemeta.strem.io/meta/series/${imdb}.json`)).meta);
  tries.push(async () => { const d = ((await getJSON(`https://v3.sg.media-imdb.com/suggestion/t/${imdb}.json`)).d || []).find(x => x.id === imdb); return d && { name: d.l }; });
  tries.push(async () => ({ name: (await getJSON(`https://api.tvmaze.com/lookup/shows?imdb=${imdb}`)).name }));
  for (const t of tries) { try { const m = await t(); if (m && m.name) return m; } catch {} }
  return null;
}
async function viaNames(imdb, tkey, metaBase) {
  const m = await nameFor(imdb, metaBase);
  if (!m) return null;
  const want = sq(m.name);
  const results = ((await tmdb('/search/tv?query=' + encodeURIComponent(m.name), tkey)).results || [])
    .filter(r => sq(r.name) === want || sq(r.original_name) === want);
  const pk = results.find(r => (r.origin_country || []).includes('PK') || r.original_language === 'ur');
  if (pk) return { id: pk.id };
  if (results.length) return null; // TMDB knows a show with this name and it is not Pakistani
  // TMDB does not know it at all (new show). The official-channel list is the gate: no match there, no streams.
  return { info: { pk: true, titles: [m.name], seasons: [], meta: { source: 'name-only' } } };
}
async function showInfo(ref, tkey, metaBase) {
  const ck = 'show:' + (ref.imdb || 'tmdb' + ref.tmdb);
  const hit = cget(ck);
  if (hit !== undefined) return hit;
  let id = ref.tmdb;
  if (ref.imdb) {
    const f = await tmdb(`/find/${ref.imdb}?external_source=imdb_id`, tkey);
    id = f.tv_results && f.tv_results[0] && f.tv_results[0].id;
  }
  if (!id && ref.imdb) {
    const v = await viaNames(ref.imdb, tkey, baseUrl(metaBase));
    if (v && v.info) return cset(ck, v.info, 7 * D);
    if (v && v.id) id = v.id;
  }
  if (!id) return cset(ck, { pk: false, meta: { reason: 'name not found, or TMDB lists it as non-Pakistani' } }, H);
  const d = await tmdb(`/tv/${id}?append_to_response=alternative_titles`, tkey);
  const countries = d.origin_country || [];
  const networks = (d.networks || []).map(n => String(n.name || ''));
  const prodPK = (d.production_countries || []).some(c => c.iso_3166_1 === 'PK');
  const pk = countries.includes('PK') || prodPK
    || networks.some(n => DEFAULT_CHANNELS.some(c => n.toLowerCase().startsWith(c)))
    || (['ur', 'pa'].includes(d.original_language) && !countries.length);
  const alt = ((d.alternative_titles && d.alternative_titles.results) || []).map(t => t.title);
  const titles = [...new Set([d.name, d.original_name, ...alt].filter(t => t && isLatin(t)))].slice(0, 4);
  const seasons = (d.seasons || []).filter(s => s.season_number > 0).map(s => ({ n: s.season_number, count: s.episode_count }));
  return cset(ck, { pk, titles, seasons, meta: { tmdbId: id, countries, lang: d.original_language, networks } }, 7 * D);
}

/* ---------- YouTube ---------- */
async function details(ids, key) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const j = await yt('videos', { part: 'contentDetails,status,statistics,snippet', id: ids.slice(i, i + 50).join(',') }, key);
    for (const v of j.items || []) out.set(v.id, {
      dur: isoSecs(v.contentDetails.duration),
      embed: !!v.status.embeddable,
      hd: v.contentDetails.definition === 'hd',
      cc: v.contentDetails.caption === 'true',
      views: +(v.statistics && v.statistics.viewCount) || 0,
      pub: (v.snippet && v.snippet.publishedAt) || '',
    });
  }
  return out;
}
async function findPlaylists(titles, key, chans, dbg) {
  const ck = 'pls:' + norm(titles[0]);
  const hit = cget(ck);
  if (hit !== undefined) return hit;
  let ids = [];
  const seenQ = new Set();
  for (const t of titles.slice(0, 3)) {
    if (seenQ.has(sq(t))) continue;
    seenQ.add(sq(t));
    if (seenQ.size > 2) break;
    const j = await yt('search', { part: 'snippet', type: 'playlist', maxResults: 10, q: t + ' drama' }, key);
    if (dbg) (dbg.playlistSearchResults = dbg.playlistSearchResults || []).push(...(j.items || []).map(i => i.snippet.channelTitle + ' | ' + i.snippet.title));
    ids = (j.items || []).filter(i => chanOk(i.snippet.channelTitle, chans) && titleMatch(i.snippet.title, titles)).map(i => i.id.playlistId);
    if (ids.length) break;
  }
  return cset(ck, ids, ids.length ? 30 * D : 6 * H);
}
async function playlistVideos(pid, key) {
  const ck = 'pl:' + pid;
  const hit = cget(ck);
  if (hit !== undefined) return hit;
  const items = [];
  let page = '';
  do {
    const j = await yt('playlistItems', { part: 'snippet', playlistId: pid, maxResults: 50, pageToken: page }, key);
    for (const it of j.items || []) {
      const s = it.snippet;
      if (s.resourceId && s.resourceId.videoId && !/^(private|deleted) video$/i.test(s.title))
        items.push({ id: s.resourceId.videoId, title: decode(s.title), channel: s.videoOwnerChannelTitle || s.channelTitle || '' });
    }
    page = j.nextPageToken;
  } while (page && items.length < 400);
  const det = await details(items.map(i => i.id), key);
  const vids = items.filter(i => det.has(i.id)).map(i => ({ ...i, ...det.get(i.id) }));
  return cset(ck, vids, 3 * H);
}
async function searchEpisode(titles, n, key, chans) {
  const ck = 'ep:' + norm(titles[0]) + ':' + n;
  const hit = cget(ck);
  if (hit !== undefined) return hit;
  const j = await yt('search', { part: 'snippet', type: 'video', videoDuration: 'long', maxResults: 15, q: `${titles[0]} episode ${n}` }, key);
  const c = (j.items || []).filter(i => chanOk(i.snippet.channelTitle, chans) && titleMatch(i.snippet.title, titles)
    && epNum(decode(i.snippet.title)) === n && !BAD.test(i.snippet.title));
  const det = await details(c.map(i => i.id.videoId), key);
  const vids = c.map(i => ({ id: i.id.videoId, title: decode(i.snippet.title), channel: i.snippet.channelTitle, ...det.get(i.id.videoId) }))
    .filter(v => v.dur >= MIN_EPISODE_SECS);
  return cset(ck, vids, vids.length ? 30 * D : H);
}

/* ---------- picking the right episode ---------- */
function rank(list) { return list.sort((a, b) => (b.embed - a.embed) || (b.dur - a.dur)).slice(0, 3); }
function choose(videos, ref, abs, last) {
  const good = videos.filter(v => v.dur >= MIN_EPISODE_SECS && !BAD.test(v.title));
  const bySeason = good.filter(v => seasonNum(v.title) === ref.season && epNum(v.title) === ref.episode);
  if (bySeason.length) return rank(bySeason);
  for (const n of ref.season > 1 ? [abs, ref.episode] : [ref.episode]) {
    const m = good.filter(v => epNum(v.title) === n);
    if (m.length) return rank(m);
  }
  if (last) { // the finale is often titled "Last Episode" without a number
    const m = good.filter(v => /\b(last|final)\s+(episode|ep)\b/i.test(v.title));
    if (m.length) return rank(m);
  }
  return [];
}

async function getStreams(cfg, rawId, dbg) {
  const ref = parseId(rawId);
  if (!ref) return [];
  const info = await showInfo(ref, cfg.t, cfg.m);
  if (dbg) dbg.show = info;
  if (!info.pk || !info.titles.length) { console.log('skip', rawId, (info.meta && info.meta.reason) || 'not marked Pakistani'); return []; }
  const chans = [...DEFAULT_CHANNELS, ...(cfg.c || []).map(c => String(c).toLowerCase().trim()).filter(Boolean)];
  const abs = info.seasons.filter(s => s.n < ref.season).reduce((a, s) => a + s.count, 0) + ref.episode;

  const seen = new Set(), vids = [];
  const pls = await findPlaylists(info.titles, cfg.y, chans, dbg);
  for (const pid of pls.slice(0, 3))
    for (const v of await playlistVideos(pid, cfg.y)) if (!seen.has(v.id)) { seen.add(v.id); vids.push(v); }
  const last = info.seasons.some(x => x.n === ref.season && x.count === ref.episode);
  let picks = choose(vids, ref, abs, last);
  if (dbg) Object.assign(dbg, { wanted: { season: ref.season, episode: ref.episode, absolute: abs }, playlistsUsed: pls.slice(0, 3), playlistVideoCount: vids.length, sampleVideoTitles: vids.slice(0, 8).map(v => v.title), pickedFromPlaylist: picks.length });
  if (!picks.length) {
    picks = rank(await searchEpisode(info.titles, ref.season > 1 ? abs : ref.episode, cfg.y, chans));
    if (dbg) dbg.pickedFromVideoSearch = picks.length;
  }

  console.log('ok', rawId, info.titles[0], picks.length + ' picks');
  const show = info.titles[0];
  const epLabel = (ref.season > 1 ? 'S' + ref.season + ' \u00b7 ' : '') + 'Episode ' + ref.episode;
  const fmtDur = sec => { const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return h ? h + 'h ' + m + 'm' : m + ' min'; };
  const fmtViews = n => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M views' : n >= 1e3 ? Math.round(n / 1e3) + 'K views' : n + ' views';
  const fmtDate = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
  const binge = { bingeGroup: 'pk-drama-' + norm(show).replace(/ /g, '-') };
  const appLink = cfg.a !== 0 && cfg.a !== false;
  return picks.flatMap(v => {
    const desc = [
      show + ' \u2014 ' + epLabel,
      [v.channel, fmtDur(v.dur), v.pub && fmtDate(v.pub)].filter(Boolean).join(' \u00b7 '),
      [v.views ? fmtViews(v.views) : '', v.cc ? 'CC' : ''].filter(Boolean).join(' \u00b7 '),
    ].filter(Boolean).join('\n');
    const q = v.hd ? 'HD' : 'SD';
    const out = [];
    if (v.embed) out.push({ name: 'PK Drama\n' + q, title: desc, description: desc, ytId: v.id, behaviorHints: binge });
    if (appLink || !v.embed) out.push({ name: 'PK Drama \u2197\nYouTube app', title: desc, description: desc, externalUrl: 'https://www.youtube.com/watch?v=' + v.id, behaviorHints: binge });
    return out;
  });
}

/* ---------- HTTP ---------- */
const manifest = cfgured => ({
  id: 'community.pk-dramas.youtube',
  version: '1.1.0',
  name: 'PK Drama',
  description: 'Plays Pakistani dramas from the official YouTube channels. Use it next to any catalogue addon (AIOMetadata, TMDB).',
  resources: ['stream'],
  types: ['series'],
  idPrefixes: ['tt', 'tmdb:'],
  catalogs: [],
  behaviorHints: { configurable: true, configurationRequired: !cfgured },
});

const inflight = new Map();
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'cache-control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
function readCfg(s) {
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    return c && c.y && c.t ? c : null;
  } catch { return null; }
}

const handler = async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, '');
  // On Vercel the rewrite passes the original path as ?path=...; locally it is just the URL path.
  const u = new URL(req.url, 'http://x');
  const parts = (u.searchParams.get('path') ?? u.pathname).split('/').filter(Boolean);
  if (parts[0] === 'api') parts.shift();
  try {
    if (!parts.length || parts[0] === 'configure' || parts[1] === 'configure') return send(res, 200, PAGE, 'text/html');
    if (parts[0] === 'manifest.json') return send(res, 200, manifest(false));
    const cfg = readCfg(parts[0]);
    if (!cfg) return send(res, 400, { error: 'Invalid install link. Open the configure page and create a new one.' });
    if (parts[1] === 'manifest.json') return send(res, 200, manifest(true));
    if (parts[1] === 'debug' && parts[2]) { // uses ~100+ YouTube quota units; shows why a title gets no streams
      const dbg = {};
      bypass = true;
      try { dbg.streams = await getStreams(cfg, parts[2].replace(/\.json$/, ''), dbg); } catch (e) { dbg.error = e.message; } finally { bypass = false; }
      return send(res, 200, dbg);
    }
    if (parts[1] === 'stream' && parts[2] === 'series' && parts[3]) {
      const id = parts[3].replace(/\.json$/, '');
      console.log('stream request', id);
      const k = cfg.y + '|' + id;
      if (!inflight.has(k)) inflight.set(k, getStreams(cfg, id).finally(() => inflight.delete(k)));
      return send(res, 200, { streams: await inflight.get(k) });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error('request failed:', e.message);
    send(res, 200, { streams: [] }); // a failure (e.g. YouTube quota) should never break the app
  }
};
const server = http.createServer(handler);

/* ---------- configure page ---------- */
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>PK Drama</title>
<style>
:root{color-scheme:light dark;--bg:#f3f1ec;--card:#fffefb;--ink:#17201c;--mute:#5d6b64;--line:#dcd8cd;--acc:#0b6b55;--onacc:#fff;--soft:#e6efe9;--warn:#9a4b00}
@media(prefers-color-scheme:dark){:root{--bg:#0f1512;--card:#17201c;--ink:#e8efe9;--mute:#9db0a6;--line:#2a3832;--acc:#46c4a0;--onacc:#06120d;--soft:#1c2b25;--warn:#ffb86b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:600px;margin:0 auto;padding:48px 20px 72px}
.eyebrow{margin:0 0 10px;font-size:.78rem;letter-spacing:.14em;text-transform:uppercase;color:var(--acc);font-weight:700}
h1{margin:0 0 14px;font:600 2.3rem/1.1 "Iowan Old Style","Palatino Linotype",Georgia,serif;letter-spacing:-.01em}
.lead{margin:0 0 32px;color:var(--mute);max-width:46ch}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:22px 22px 20px;margin-bottom:16px}
h2{display:flex;align-items:center;gap:10px;margin:0 0 4px;font-size:1.05rem}
h2 b{display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;background:var(--acc);color:var(--onacc);font-size:.85rem}
h2 i{font-style:normal;font-weight:400;font-size:.8rem;color:var(--mute);margin-left:auto}
.sub{margin:0 0 4px;color:var(--mute);font-size:.92rem}
label{display:block;margin:18px 0 6px;font-weight:600;font-size:.92rem}
input[type=password],input[type=text]{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
input::placeholder{color:var(--mute);opacity:.7}
small{display:block;margin-top:6px;color:var(--mute);font-size:.84rem}
a{color:var(--acc)}
.row{display:flex;gap:10px;align-items:flex-start;margin-top:18px}
.row input{margin-top:5px;accent-color:var(--acc);width:18px;height:18px;flex:none}
.row label{margin:0}
.prev{margin:14px 0 0;padding:14px 16px;border-radius:10px;background:var(--soft);border:1px solid var(--line);font-size:.9rem;line-height:1.5}
.prev .n{display:inline-block;margin-right:8px;padding:1px 8px;border-radius:5px;background:var(--acc);color:var(--onacc);font-weight:700;font-size:.78rem}
.prev .t{font-weight:600}.prev .m{color:var(--mute)}
button,a.btn{display:inline-block;margin:18px 10px 0 0;padding:11px 20px;border:1px solid var(--acc);border-radius:8px;background:var(--acc);color:var(--onacc);font:inherit;font-weight:650;text-decoration:none;cursor:pointer}
button.alt,a.btn.alt{background:transparent;color:var(--acc)}
:focus-visible{outline:3px solid #f2b705;outline-offset:2px}
#msg{margin:12px 0 0;color:var(--warn);font-size:.9rem;min-height:1.2em}
#out{display:none;margin-top:6px}
code{display:block;word-break:break-all;padding:12px;border-radius:8px;background:var(--bg);border:1px solid var(--line);font-size:.8rem;user-select:all}
ol{margin:14px 0 0;padding-left:20px;color:var(--mute);font-size:.9rem}
footer{margin-top:26px;color:var(--mute);font-size:.84rem}
</style></head><body><main>
<p class="eyebrow">Addon for Nuvio and Stremio</p>
<h1>Pakistani dramas, straight from YouTube</h1>
<p class="lead">Keep your own catalogues. Open any Pakistani drama and this addon adds the episode from the official channels.</p>

<section class="card"><h2><b>1</b>Connect your keys</h2>
<p class="sub">Both are free and take a couple of minutes.</p>
<label for="y">YouTube Data API key</label><input id="y" type="password" autocomplete="off" spellcheck="false">
<small><a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" target="_blank" rel="noopener">Enable YouTube Data API v3</a>, then create an API key under Credentials. New shows cost about 100 of your 10,000 daily units.</small>
<label for="t">TMDB key</label><input id="t" type="password" autocomplete="off" spellcheck="false">
<small>From <a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener">TMDB API settings</a>. The v3 key or the long Read Access Token both work.</small></section>

<section class="card"><h2><b>2</b>Make it yours<i>optional</i></h2>
<label for="c">Extra YouTube channels</label><input id="c" type="text" placeholder="Hum Sitaray, Shan TV" autocomplete="off">
<small>Added to Hum TV, ARY Digital, Geo, Green, Express, A-Plus, TV One, Urdu 1 and others.</small>
<label for="m">Catalogue addon link</label><input id="m" type="text" placeholder="https://.../manifest.json" autocomplete="off">
<small>Your AIOMetadata install link. Helps identify brand-new shows that TMDB does not list yet.</small>
<div class="row"><input id="a" type="checkbox" checked><label for="a">Also show an "Open in YouTube app" option<small>Handy if in-app playback is slow or a video blocks embedding.</small></label></div></section>

<section class="card"><h2><b>3</b>Install</h2>
<p class="sub">This is how each source will look in Nuvio.</p>
<div class="prev"><span class="n">HD</span><span class="t">Tan Man Neel o Neel \u2014 Episode 5</span><br><span class="m">HUM TV \u00b7 41 min \u00b7 11 Jan 2025<br>12M views \u00b7 CC</span></div>
<button id="go">Create install link</button><p id="msg" role="alert"></p>
<div id="out"><code id="url"></code>
<button id="copy">Copy link</button><a class="btn alt" id="app" href="#">Open in Stremio</a>
<ol><li>Copy the link.</li><li>In Nuvio open Settings, Addons, Add Addon.</li><li>Paste it and confirm.</li></ol></div></section>
<footer>Your keys live only inside the install link. Nothing is stored on this server, so keep the link private.</footer>
</main><script>
var $=function(i){return document.getElementById(i)};
$('go').onclick=function(){
 var y=$('y').value.trim(),t=$('t').value.trim(),m=$('m').value.trim(),msg=$('msg');
 msg.textContent='';
 if(y.length<20){msg.textContent='Paste your YouTube API key first.';return}
 if(t.length<20){msg.textContent='Paste your TMDB key first.';return}
 if(m&&m.indexOf('https://')!==0){msg.textContent='The catalogue link must start with https://';return}
 var cfg={y:y,t:t,c:$('c').value.split(',').map(function(s){return s.trim()}).filter(Boolean)};
 if(m)cfg.m=m;
 if(!$('a').checked)cfg.a=0;
 var b=btoa(unescape(encodeURIComponent(JSON.stringify(cfg)))).split('+').join('-').split('/').join('_').split('=').join('');
 var u=location.origin+'/'+b+'/manifest.json';
 $('url').textContent=u;
 $('app').href='stremio://'+u.split('://')[1];
 $('out').style.display='block';
 $('out').scrollIntoView({behavior:'smooth',block:'nearest'});
};
$('copy').onclick=function(){var b=this;navigator.clipboard.writeText($('url').textContent).then(function(){b.textContent='Copied';setTimeout(function(){b.textContent='Copy link'},1800)})};
</script></body></html>`;

if (require.main === module) server.listen(PORT, () => console.log('PK Dramas addon on port ' + PORT));
// Default export is the request handler itself (Vercel requires a function or server).
module.exports = handler;
Object.assign(handler, { handler, epNum, seasonNum, choose, parseId, titleMatch, BAD });
