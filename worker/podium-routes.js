// podium-routes.js — the ncbl-podium Worker
// Used by the NCBL podium graphics site (https://leaflikely.github.io/PodiumGraphic/)
// and by its "Fetch part pictures" GitHub job.
//
// Routes:
//   GET /podium/avatar?id=<discord user id>          -> the user's avatar image (PNG)
//   GET /podium/wiki?type=blade|ratchet|bit&name=..   -> the part's image from beyblade.fandom.com
//   GET /podium/wiki-colors?type=..&name=..           -> list of every picture (color) on the part's wiki page
//   GET /podium/img?url=<static.wikia.nocookie.net url> -> one of those pictures (wiki pictures only)
//   POST /podium/admin/fetch-all {only?, refresh?, clean?} -> starts the site's "Fetch part pictures" GitHub job
//   GET  /podium/admin/status                          -> how the latest "Fetch part pictures" run is going
//   POST /podium/defaults {part, key}                  -> saves a part's default picture to the site (parts/defaults.json)
//   POST /podium/settings {setting, value}             -> saves a look setting everyone starts with (parts/settings.json)
//
// Secrets on the Worker (Cloudflare dashboard > Workers & Pages > ncbl-podium > Settings > Variables and Secrets):
//   DISCORD_BOT_TOKEN   Discord bot token (for avatars)
//   GITHUB_TOKEN        GitHub key for leaflikely/PodiumGraphic with Actions: read and write (picture job)
//                       and Contents: read and write (saving part defaults to parts/defaults.json)
//
// Runs as its own Worker (named ncbl-podium). It deploys by itself: the "Deploy Worker" GitHub job
// runs whenever this file changes on main. To deploy by hand instead, from the worker/ folder:
//   npx wrangler deploy podium-routes.js --name ncbl-podium --compatibility-date 2026-12-01
//   npx wrangler secret put DISCORD_BOT_TOKEN --name ncbl-podium
// (It can also be imported into another Worker via handlePodium, but doesn't need to be.)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'X-Display-Name, X-Source-Url',
};
const WIKI_API = 'https://beyblade.fandom.com/api.php';
const UA = 'NCBL-Podium-Graphics/1.0 (NorCal Beyblade League tournament graphics)';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

export async function handlePodium(request, env, ctx) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/podium/')) return null;
  if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
  try {
    if (url.pathname === '/podium/avatar') return await discordAvatar(url, env);
    if (url.pathname === '/podium/debug') return await discordDebug(url, env);
    if (url.pathname === '/podium/wiki') return await wikiPart(url, ctx);
    if (url.pathname === '/podium/wiki-colors') return await wikiColors(url, ctx);
    if (url.pathname === '/podium/img') return await wikiImage(url, ctx);
    if (url.pathname === '/podium/admin/fetch-all' && request.method === 'POST') return await adminFetchAll(request, env);
    if (url.pathname === '/podium/admin/status') return await adminStatus(env);
    if (url.pathname === '/podium/defaults' && request.method === 'POST') return await saveDefault(request, env);
    if (url.pathname === '/podium/settings' && request.method === 'POST') return await saveSetting(request, env);
    return json({ error: 'unknown podium route' }, 404);
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500);
  }
}

// ---------- Discord check page (never shows the token itself) ----------
function cleanToken(t) {
  return String(t || '').trim().replace(/^Bot\s+/i, '').replace(/^["']|["']$/g, '');
}
async function discordDebug(url, env) {
  const raw = String(env.DISCORD_BOT_TOKEN || '');
  const tok = cleanToken(raw);
  const out = {
    tokenIsSet: !!raw,
    tokenLength: tok.length,
    tokenPieces: tok.split('.').length,
    tokenHasOddCharacters: /[^A-Za-z0-9._-]/.test(tok),
    looksLikeBotToken: tok.split('.').length === 3 && tok.length >= 59 && !/[^A-Za-z0-9._-]/.test(tok),
  };
  const call = async (path) => {
    try {
      const r = await fetch('https://discord.com/api/v10' + path, {
        headers: { Authorization: `Bot ${tok}`, 'User-Agent': 'DiscordBot (https://ncblast.pages.dev, 1.0)' },
      });
      return { status: r.status, server: r.headers.get('server'), contentType: r.headers.get('content-type'), body: (await r.text()).slice(0, 300) };
    } catch (e) { return { failed: String(e && e.message || e) }; }
  };
  out.botLogin = await call('/users/@me');
  const id = (url.searchParams.get('id') || '').trim();
  if (id) { out.idLength = id.length; out.userLookup = await call(`/users/${encodeURIComponent(id)}`); }
  if (out.botLogin.body) {
    try { const me = JSON.parse(out.botLogin.body); out.botLogin.body = me.username ? `logged in as bot: ${me.username}` : out.botLogin.body; } catch (e) {}
  }
  return json(out);
}

// ---------- Discord avatar ----------
async function discordAvatar(url, env) {
  const id = (url.searchParams.get('id') || '').trim();
  if (!/^\d{15,21}$/.test(id)) return json({ error: 'That does not look like a Discord user ID (should be a long number).' }, 400);
  if (!env.DISCORD_BOT_TOKEN) return json({ error: 'DISCORD_BOT_TOKEN secret is not set on the Worker.' }, 500);

  const r = await fetch(`https://discord.com/api/v10/users/${id}`, {
    headers: {
      Authorization: `Bot ${cleanToken(env.DISCORD_BOT_TOKEN)}`,
      'User-Agent': 'DiscordBot (https://ncblast.pages.dev, 1.0)',
    },
  });
  if (r.status === 404) return json({ error: 'No Discord user with that ID.' }, 404);
  if (!r.ok) {
    const body = (await r.text()).slice(0, 300);
    const hint = r.status === 401 ? ' (the bot token is wrong — reset it and run the secret command again)' : '';
    return json({ error: `Discord said ${r.status}${hint}: ${body}` }, 502);
  }
  const user = await r.json();

  const imgUrl = user.avatar
    ? `https://cdn.discordapp.com/avatars/${id}/${user.avatar}.png?size=512`
    : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(id) >> 22n) % 6n)}.png`;
  const img = await fetch(imgUrl);
  if (!img.ok) return json({ error: `Could not download avatar (${img.status})` }, 502);

  const name = user.global_name || user.username || '';
  return new Response(img.body, {
    headers: {
      ...CORS,
      'Content-Type': img.headers.get('Content-Type') || 'image/png',
      'Cache-Control': 'public, max-age=3600',
      'X-Display-Name': encodeURIComponent(name),
    },
  });
}

// ---------- Wiki part image ----------
function candidateTitles(type, name) {
  const spaced = name.replace(/\s+/g, ' ').trim();
  const squished = spaced.replace(/\s+/g, '');
  const t = (p) => [`${p} - ${squished}`, `${p} - ${spaced}`];
  if (type === 'ratchet') return [...new Set([`Ratchet - ${spaced}`, `Ratchet - ${squished}`])];
  if (type === 'bit') return [...new Set([...t('Bit').reverse()])]; // bits keep spaces: "Bit - Low Rush"
  // blades: basic/UX blades, then CX parts
  return [...new Set([...t('Blade'), ...t('Main Blade'), ...t('Over Blade'), ...t('Lock Chip'), ...t('Assist Blade')])];
}

async function wikiGet(params) {
  const u = new URL(WIKI_API);
  for (const [k, v] of Object.entries({ format: 'json', formatversion: '2', ...params })) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`wiki API ${r.status}`);
  return r.json();
}

// Pull the first infobox image URL out of a page's HTML.
async function infoboxImage(title) {
  const d = await wikiGet({ action: 'parse', page: title, prop: 'text', redirects: '1' });
  const html = d && d.parse && d.parse.text;
  if (!html) return null;
  const box = html.indexOf('portable-infobox');
  const scope = box >= 0 ? html.slice(box) : html;
  const m = scope.match(/https:\/\/static\.wikia\.nocookie\.net\/[^"'\s)]+?\.(?:png|jpe?g|webp|gif)[^"'\s)]*/i);
  return m ? m[0].replace(/&amp;/g, '&') : null;
}

async function findImageUrl(type, name) {
  const titles = candidateTitles(type, name);
  // 1) Ask for the "page image" of every candidate title at once.
  const d = await wikiGet({ action: 'query', titles: titles.join('|'), prop: 'pageimages', piprop: 'original', redirects: '1' });
  const pages = (d.query && d.query.pages) || [];
  const redirectMap = {};
  for (const x of [...((d.query && d.query.normalized) || []), ...((d.query && d.query.redirects) || [])]) redirectMap[x.from] = x.to;
  const resolve = (t) => { let s = t; for (let i = 0; i < 3 && redirectMap[s]; i++) s = redirectMap[s]; return s; };
  for (const t of titles) {
    const p = pages.find((pg) => pg.title === resolve(t) && !pg.missing);
    if (p && p.original && p.original.source) return { url: p.original.source, title: p.title };
  }
  // 2) Page exists but no page image -> read the infobox.
  for (const t of titles) {
    const p = pages.find((pg) => pg.title === resolve(t) && !pg.missing);
    if (p) { const u = await infoboxImage(p.title); if (u) return { url: u, title: p.title }; }
  }
  // 3) Last try: wiki search.
  const prefix = type === 'ratchet' ? 'Ratchet' : type === 'bit' ? 'Bit' : 'Blade';
  const s = await wikiGet({ action: 'query', list: 'search', srsearch: `${prefix} ${name}`, srlimit: '5' });
  const hits = ((s.query && s.query.search) || []).map((h) => h.title).filter((ti) => / - /.test(ti));
  const want = name.replace(/\s+/g, '').toLowerCase();
  const hit = hits.find((ti) => ti.split(' - ').slice(1).join(' - ').replace(/\s+/g, '').toLowerCase() === want);
  if (hit) { const u = await infoboxImage(hit); if (u) return { url: u, title: hit }; }
  return null;
}

async function wikiPart(url, ctx) {
  const type = (url.searchParams.get('type') || 'blade').toLowerCase();
  const name = (url.searchParams.get('name') || '').trim();
  if (!name || name.length > 60) return json({ error: 'Missing or too-long part name.' }, 400);
  if (!['blade', 'ratchet', 'bit'].includes(type)) return json({ error: 'type must be blade, ratchet or bit' }, 400);

  const cache = caches.default;
  const cacheKey = new Request(`https://podium-cache/wiki/${type}/${encodeURIComponent(name.toLowerCase())}`);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const found = await findImageUrl(type, name);
  if (!found) return json({ error: `Couldn't find "${name}" (${type}) on the Beyblade wiki.` }, 404);
  const host = new URL(found.url).hostname;
  if (host !== 'static.wikia.nocookie.net') return json({ error: 'Unexpected image host' }, 502);

  const img = await fetch(found.url, { headers: { 'User-Agent': UA } });
  if (!img.ok) return json({ error: `Could not download wiki image (${img.status})` }, 502);
  const resp = new Response(await img.arrayBuffer(), {
    headers: {
      ...CORS,
      'Content-Type': img.headers.get('Content-Type') || 'image/png',
      'Cache-Control': 'public, max-age=604800',
      'X-Source-Url': `https://beyblade.fandom.com/wiki/${encodeURIComponent(found.title.replace(/ /g, '_'))}`,
    },
  });
  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

// ---------- Every color of a part ----------
// Reads the part's wiki page and lists each picture with its caption (gallery caption, or the
// infobox tab name). Logos, icons and tiny pictures are left out. Open this route in a browser
// to see exactly what it finds for a part.
const SKIP_IMG = /(icon|logo|button|banner|wordmark|site-|favicon|placeholder|\.svg)/i;
function fullSize(u) {
  return u.replace(/&amp;/g, '&').replace(/\/scale-to-(width|height)(-down)?\/\d+/g, '').replace(/\/smart\/width\/\d+\/height\/\d+/g, '');
}
function cleanText(h) {
  return String(h || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}
function listPictures(html) {
  const out = [];
  const seen = new Set();
  const gal = html.search(/id="Gallery"|class="[^"]*wikia-gallery/);
  const imgRe = /<img\b[^>]*>/gi;
  let m;
  while ((m = imgRe.exec(html))) {
    const tag = m[0];
    const file = (tag.match(/data-image-name="([^"]+)"/) || [])[1] || '';
    const src = (tag.match(/data-src="([^"]+)"/) || tag.match(/\ssrc="([^"]+)"/) || [])[1] || '';
    if (!file || !/static\.wikia\.nocookie\.net/.test(src) || SKIP_IMG.test(file)) continue;
    const w = Number((tag.match(/\swidth="(\d+)"/) || [])[1] || 999);
    if (w < 40) continue;
    const key = file.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // caption: the text right after this picture (gallery caption), or the infobox tab it sits in
    const nextImg = html.indexOf('<img', m.index + 4);
    const after = html.slice(m.index, Math.min(m.index + 2500, nextImg < 0 ? html.length : nextImg));
    const cap = (after.match(/class="(?:lightbox-caption|gallerytext|pi-caption)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|figcaption)>/) || [])[1];
    const before = html.slice(Math.max(0, m.index - 3000), m.index);
    const tabs = [...before.matchAll(/class="pi-tab-link[^"]*"[^>]*>([\s\S]*?)<\/li>/g)].map(t => cleanText(t[1]));
    const where = before.includes('portable-infobox') && !/<\/aside>/.test(before.slice(before.lastIndexOf('portable-infobox'))) ? 'infobox'
      : gal >= 0 && m.index > gal ? 'gallery' : 'page';
    out.push({
      file,
      url: fullSize(src),
      caption: cleanText(cap) || (where === 'infobox' && tabs.length ? tabs[Math.min(tabs.length - 1, out.filter(o => o.where === 'infobox').length)] : '') || file.replace(/\.[a-z]+$/i, '').replace(/_/g, ' '),
      where,
    });
  }
  // Infobox and gallery pictures are the part itself; other page pictures are used only if there are none.
  const main = out.filter(o => o.where !== 'page');
  return (main.length ? main : out).slice(0, 40);
}
async function wikiColors(url, ctx) {
  const type = (url.searchParams.get('type') || 'blade').toLowerCase();
  const name = (url.searchParams.get('name') || '').trim();
  if (!name || name.length > 60) return json({ error: 'Missing or too-long part name.' }, 400);
  if (!['blade', 'ratchet', 'bit'].includes(type)) return json({ error: 'type must be blade, ratchet or bit' }, 400);
  const found = await findImageUrl(type, name);
  if (!found) return json({ error: `Couldn't find "${name}" (${type}) on the Beyblade wiki.` }, 404);
  const d = await wikiGet({ action: 'parse', page: found.title, prop: 'text', redirects: '1' });
  const html = (d && d.parse && d.parse.text) || '';
  const colors = listPictures(html);
  return new Response(JSON.stringify({
    part: name, page: found.title,
    pageUrl: `https://beyblade.fandom.com/wiki/${encodeURIComponent(found.title.replace(/ /g, '_'))}`,
    count: colors.length, colors,
  }, null, 2), { headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } });
}
async function wikiImage(url, ctx) {
  const target = url.searchParams.get('url') || '';
  let u;
  try { u = new URL(target); } catch (e) { return json({ error: 'Bad picture address.' }, 400); }
  if (u.protocol !== 'https:' || u.hostname !== 'static.wikia.nocookie.net') return json({ error: 'Only Beyblade wiki pictures are allowed.' }, 400);
  const cache = caches.default;
  const cacheKey = new Request(`https://podium-cache/img/${encodeURIComponent(u.toString())}`);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;
  const img = await fetch(u.toString(), { headers: { 'User-Agent': UA } });
  if (!img.ok) return json({ error: `Could not download picture (${img.status})` }, 502);
  const type = img.headers.get('Content-Type') || '';
  if (!/^image\//.test(type)) return json({ error: 'That address is not a picture.' }, 502);
  const resp = new Response(await img.arrayBuffer(), {
    headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'public, max-age=604800' },
  });
  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
  return resp;
}

// ---------- Organizer button: start the site's "Fetch part pictures" job on GitHub ----------
const GH_REPO = 'leaflikely/PodiumGraphic';
const GH_WORKFLOW = 'fetch-parts.yml';
function ghHeaders(env) {
  const h = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': UA };
  if (env.GITHUB_TOKEN) h.Authorization = `Bearer ${String(env.GITHUB_TOKEN).trim()}`;
  return h;
}
async function adminFetchAll(request, env) {
  if (!env.GITHUB_TOKEN) return json({ error: 'The GitHub key (GITHUB_TOKEN) is not set on the Worker yet.' }, 500);
  let body = {};
  try { body = await request.json(); } catch (e) {}
  // Anyone can press the button, so only one job at a time: refuse while one is queued or running.
  const last = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/${GH_WORKFLOW}/runs?per_page=1`, { headers: ghHeaders(env) });
  if (last.ok) {
    const run = ((await last.json()).workflow_runs || [])[0];
    if (run && run.status !== 'completed') return json({ error: 'The picture job is already running. It updates the site by itself when it finishes.' }, 409);
  }
  const only = String(body.only || '').slice(0, 500);
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/${GH_WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: { ...ghHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'main', inputs: { only, refresh: body.refresh ? 'true' : 'false', clean: body.clean ? 'true' : 'false' } }),
  });
  if (r.status === 204) return json({ ok: true });
  const t = (await r.text()).slice(0, 300);
  const hint = r.status === 401 ? ' (the GitHub key is wrong or expired)' : r.status === 403 || r.status === 404 ? ' (the GitHub key needs "Actions: Read and write" on PodiumGraphic)' : '';
  return json({ error: `GitHub said ${r.status}${hint}: ${t}` }, 502);
}
async function adminStatus(env) {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/${GH_WORKFLOW}/runs?per_page=1`, { headers: ghHeaders(env) });
  if (!r.ok) return json({ error: `GitHub said ${r.status}` }, 502);
  const run = ((await r.json()).workflow_runs || [])[0];
  if (!run) return json({ run: null });
  return json({ run: { status: run.status, conclusion: run.conclusion, started: run.run_started_at || run.created_at, updated: run.updated_at, url: run.html_url } });
}

// ---------- Part defaults shared by every device: parts/defaults.json on the site ----------
const DEFAULTS_PATH = 'parts/defaults.json';
const toB64 = (str) => btoa(unescape(encodeURIComponent(str)));
const fromB64 = (b64) => decodeURIComponent(escape(atob(String(b64).replace(/\s/g, ''))));
async function saveDefault(request, env) {
  if (!env.GITHUB_TOKEN) return json({ error: 'The GitHub key (GITHUB_TOKEN) is not set on the Worker yet.' }, 500);
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const part = String(body.part || '').trim();
  const key = String(body.key || '').trim();
  if (!part || part.length > 60) return json({ error: 'Missing or too-long part name.' }, 400);
  // only pictures that are part of the site can be everyone's default
  if (key !== 'main' && !/^site:(wiki|cx)\/[A-Za-z0-9._-]+\.webp$/.test(key)) return json({ error: 'Only site pictures can be shared as defaults.' }, 400);
  const id = part.toLowerCase().replace(/\s+/g, '');
  const api = `https://api.github.com/repos/${GH_REPO}/contents/${DEFAULTS_PATH}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    // read the current file (it may not exist yet)
    const cur = await fetch(`${api}?ref=main`, { headers: ghHeaders(env) });
    let data = { version: 1, parts: {} }, sha;
    if (cur.ok) {
      const j = await cur.json();
      sha = j.sha;
      try { data = JSON.parse(fromB64(j.content)); data.parts = data.parts || {}; } catch (e) {}
    } else if (cur.status !== 404) {
      const hint = cur.status === 401 ? ' (the GitHub key is wrong or expired)' : cur.status === 403 ? ' (the GitHub key needs "Contents: Read and write" on PodiumGraphic)' : '';
      return json({ error: `GitHub said ${cur.status}${hint}` }, 502);
    }
    const at = Date.now();
    data.parts[id] = { name: part, key, at };
    const put = await fetch(api, {
      method: 'PUT',
      headers: { ...ghHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `Default picture for ${part}`, content: toB64(JSON.stringify(data, null, 1) + '\n'), branch: 'main', ...(sha ? { sha } : {}) }),
    });
    if (put.ok) return json({ ok: true, at });
    if (put.status === 409 || put.status === 422) continue; // someone saved at the same moment: read again and retry
    const hint = put.status === 401 ? ' (the GitHub key is wrong or expired)' : put.status === 403 || put.status === 404 ? ' (the GitHub key needs "Contents: Read and write" on PodiumGraphic)' : '';
    return json({ error: `GitHub said ${put.status}${hint}` }, 502);
  }
  return json({ error: 'Too many people saving at once. Try again.' }, 503);
}

// ---------- look settings everyone starts with (parts/settings.json) ----------
// Only the settings listed here can be saved, each with its own allowed values.
const SETTINGS_PATH = 'parts/settings.json';
const SETTING_RULES = {
  quoteOutline: (v) => Number.isInteger(v) && v >= 0 && v <= 12,   // quote outline thickness, px
};
async function saveSetting(request, env) {
  if (!env.GITHUB_TOKEN) return json({ error: 'The GitHub key (GITHUB_TOKEN) is not set on the Worker yet.' }, 500);
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const setting = String(body.setting || '').trim();
  const value = body.value;
  const rule = Object.prototype.hasOwnProperty.call(SETTING_RULES, setting) ? SETTING_RULES[setting] : null;
  if (!rule) return json({ error: 'Unknown setting.' }, 400);
  if (!rule(value)) return json({ error: 'That value is not allowed for this setting.' }, 400);
  const api = `https://api.github.com/repos/${GH_REPO}/contents/${SETTINGS_PATH}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await fetch(`${api}?ref=main`, { headers: ghHeaders(env) });
    let data = { version: 1, settings: {} }, sha;
    if (cur.ok) {
      const j = await cur.json();
      sha = j.sha;
      try { data = JSON.parse(fromB64(j.content)); data.settings = data.settings || {}; } catch (e) {}
    } else if (cur.status !== 404) {
      const hint = cur.status === 401 ? ' (the GitHub key is wrong or expired)' : cur.status === 403 ? ' (the GitHub key needs "Contents: Read and write" on PodiumGraphic)' : '';
      return json({ error: `GitHub said ${cur.status}${hint}` }, 502);
    }
    const at = Date.now();
    data.settings[setting] = { value, at };
    const put = await fetch(api, {
      method: 'PUT',
      headers: { ...ghHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `Default ${setting}: ${value}`, content: toB64(JSON.stringify(data, null, 1) + '\n'), branch: 'main', ...(sha ? { sha } : {}) }),
    });
    if (put.ok) return json({ ok: true, at });
    if (put.status === 409 || put.status === 422) continue;
    const hint = put.status === 401 ? ' (the GitHub key is wrong or expired)' : put.status === 403 || put.status === 404 ? ' (the GitHub key needs "Contents: Read and write" on PodiumGraphic)' : '';
    return json({ error: `GitHub said ${put.status}${hint}` }, 502);
  }
  return json({ error: 'Too many people saving at once. Try again.' }, 503);
}

// Standalone Worker entry point
export default {
  async fetch(request, env, ctx) {
    return (await handlePodium(request, env, ctx)) || json({ ok: true, service: 'ncbl-podium' });
  },
};
