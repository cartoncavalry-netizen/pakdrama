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
  'express entertainment', 'a-plus', 'aplus', 'tv one', 'urdu 1', 'hum sitaray', 'geo tv', 'multiverse entertainment',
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
    const j = await yt('videos', { part: 'contentDetails,status', id: ids.slice(i, i + 50).join(',') }, key);
    for (const v of j.items || []) out.set(v.id, { dur: isoSecs(v.contentDetails.duration), embed: !!v.status.embeddable });
  }
  return out;
}
async function findPlaylists(titles, key, chans, dbg) {
  const ck = 'pls:' + norm(titles[0]);
  const hit = cget(ck);
  if (hit !== undefined) return hit;
  const j = await yt('search', { part: 'snippet', type: 'playlist', maxResults: 10, q: titles[0] + ' drama' }, key);
  if (dbg) dbg.playlistSearchResults = (j.items || []).map(i => i.snippet.channelTitle + ' | ' + i.snippet.title);
  const ids = (j.items || [])
    .filter(i => chanOk(i.snippet.channelTitle, chans) && titleMatch(i.snippet.title, titles))
    .map(i => i.id.playlistId);
  return cset(ck, ids, ids.length ? 30 * D : D);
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
function choose(videos, ref, abs) {
  const good = videos.filter(v => v.dur >= MIN_EPISODE_SECS && !BAD.test(v.title));
  const bySeason = good.filter(v => seasonNum(v.title) === ref.season && epNum(v.title) === ref.episode);
  if (bySeason.length) return rank(bySeason);
  for (const n of ref.season > 1 ? [abs, ref.episode] : [ref.episode]) {
    const m = good.filter(v => epNum(v.title) === n);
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
  let picks = choose(vids, ref, abs);
  if (dbg) Object.assign(dbg, { wanted: { season: ref.season, episode: ref.episode, absolute: abs }, playlistsUsed: pls.slice(0, 3), playlistVideoCount: vids.length, sampleVideoTitles: vids.slice(0, 8).map(v => v.title), pickedFromPlaylist: picks.length });
  if (!picks.length) {
    picks = rank(await searchEpisode(info.titles, ref.season > 1 ? abs : ref.episode, cfg.y, chans));
    if (dbg) dbg.pickedFromVideoSearch = picks.length;
  }

  console.log('ok', rawId, info.titles[0], picks.length + ' picks');
  const mins = v => Math.round(v.dur / 60) + ' min';
  return picks.flatMap(v => {
    const desc = `${v.title}\n${v.channel} - ${mins(v)}`;
    const out = [];
    if (v.embed) out.push({ name: 'PK Drama\nYouTube', title: desc, description: desc, ytId: v.id });
    out.push({ name: 'PK Drama\nYouTube app', title: desc, description: desc, externalUrl: 'https://www.youtube.com/watch?v=' + v.id });
    return out;
  });
}

/* ---------- HTTP ---------- */
const manifest = cfgured => ({
  id: 'community.pk-dramas.youtube',
  version: '1.0.0',
  name: 'PK Dramas (YouTube)',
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
<meta name="viewport" content="width=device-width,initial-scale=1"><title>PK Dramas (YouTube)</title>
<style>
:root{--bg:#edf0ee;--ink:#15221d;--mute:#52625b;--acc:#0d6b57;--line:#c5cfca}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif}
main{max-width:560px;margin:0 auto;padding:40px 20px 64px}
h1{font:600 2rem/1.15 "Iowan Old Style","Palatino Linotype",Georgia,serif;margin:0 0 12px}
p{margin:0 0 20px;color:var(--mute)}label{display:block;font-weight:600;margin:18px 0 4px}
small{display:block;color:var(--mute);margin-top:4px}
input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:4px;background:#fff;font:inherit;color:inherit}
button,a.btn{display:inline-block;margin:22px 10px 0 0;padding:10px 18px;border:0;border-radius:4px;background:var(--acc);color:#fff;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
button.alt{background:transparent;color:var(--acc);border:1px solid var(--acc)}
:focus-visible{outline:3px solid #f2b705;outline-offset:2px}
#out{display:none;margin-top:28px;padding-top:20px;border-top:1px solid var(--line)}
code{display:block;word-break:break-all;padding:10px;background:#fff;border:1px solid var(--line);border-radius:4px;font-size:.85rem}
</style></head><body><main>
<h1>Pakistani dramas from YouTube</h1>
<p>Keep your AIOMetadata catalogues. Open a Pakistani drama in Nuvio and this addon adds the episode from the official YouTube channels.</p>
<label for="y">YouTube API key</label><input id="y" autocomplete="off">
<small>Free, from Google Cloud: enable YouTube Data API v3. About 100 new-title searches a day; repeats cost nothing.</small>
<label for="t">TMDB API key</label><input id="t" autocomplete="off">
<small>Free, from themoviedb.org settings. Used to tell Pakistani shows from everything else.</small>
<label for="c">Extra channel names (optional)</label><input id="c" placeholder="Hum Sitaray, Shan TV">
<small>Comma separated. Added to Hum TV, ARY Digital, Geo, Green, Express, A-Plus, TV One and others.</small>
<label for="m">Catalogue addon link (optional)</label><input id="m" placeholder="https://.../manifest.json">
<small>Your AIOMetadata install link. Helps with brand-new shows that TMDB does not list yet.</small>
<button id="go">Create install link</button>
<div id="out"><code id="url"></code>
<button id="copy">Copy link</button><a class="btn alt" id="app" href="#">Open in Stremio</a>
<small>Paste the link in Nuvio under Settings, Addons, Add Addon. It contains your keys, so keep it private.</small></div>
</main><script>
var $=function(i){return document.getElementById(i)};
$('go').onclick=function(){
 var y=$('y').value.trim(),t=$('t').value.trim();
 if(!y||!t){alert('Both keys are needed.');return}
 var cfg={y:y,t:t,c:$('c').value.split(',').map(function(s){return s.trim()}).filter(Boolean)};
 if($('m').value.trim())cfg.m=$('m').value.trim();
 var b=btoa(unescape(encodeURIComponent(JSON.stringify(cfg)))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
 var u=location.origin+'/'+b+'/manifest.json';
 $('url').textContent=u;$('app').href='stremio://'+u.replace(/^https?:\\/\\//,'')+'';
 $('out').style.display='block';
};
$('copy').onclick=function(){navigator.clipboard.writeText($('url').textContent);this.textContent='Copied'};
</script></body></html>`;

if (require.main === module) server.listen(PORT, () => console.log('PK Dramas addon on port ' + PORT));
// Default export is the request handler itself (Vercel requires a function or server).
module.exports = handler;
Object.assign(handler, { handler, epNum, seasonNum, choose, parseId, titleMatch, BAD });
