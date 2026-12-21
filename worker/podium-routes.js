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
// Saved events (staff only). Every call needs one of:
//   Authorization: Bearer <token>  the sign-in token of a BLAST-Tools device (checked with the ncblast-db Worker)
//   X-Master-Key: <key>            the staff master key (checked with the challonge-proxy Worker)
//   POST   /podium/events/verify                      -> checks the master key, saves nothing
//   GET    /podium/events                             -> list of saved events [{ id, name, event, date, updatedAt }]
//   GET    /podium/events/<id>                        -> one event { id, name, state, images: { key: at }, updatedAt }
//   PUT    /podium/events/<id> {name, state, images}  -> creates or replaces an event (pictures not listed are removed)
//   DELETE /podium/events/<id>                        -> deletes an event and its pictures
//   GET    /podium/events/<id>/img/<key>              -> one of the event's pictures
//   PUT    /podium/events/<id>/img/<key>  (image body) -> saves one of the event's pictures
// Neither is stored here: they are checked by asking the Worker that owns them, so a change there applies here too.
//
// Secrets on the Worker (Cloudflare dashboard > Workers & Pages > ncbl-podium > Settings > Variables and Secrets):
//   DISCORD_BOT_TOKEN   Discord bot token (for avatars)
//   GITHUB_TOKEN        GitHub key for leaflikely/PodiumGraphic with Actions: read and write (picture job)
//                       and Contents: read and write (saving part defaults to parts/defaults.json)
// Bindings (set in wrangler.toml, kept by every deploy):
//   EVENTS   KV storage box PODIUM_EVENTS, holds the saved events and their pictures
//   STAFF    link to the challonge-proxy Worker, used only to check the staff master key
//   DB       link to the ncblast-db Worker, used only to check a BLAST-Tools device's sign-in
//
// Runs as its own Worker (named ncbl-podium). It deploys by itself: the "Deploy Worker" GitHub job
// runs whenever this file changes on main. To deploy by hand instead, from the worker/ folder:
//   npx wrangler deploy podium-routes.js --name ncbl-podium --compatibility-date 2026-12-01
//   npx wrangler secret put DISCORD_BOT_TOKEN --name ncbl-podium
// (It can also be imported into another Worker via handlePodium, but doesn't need to be.)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Master-Key, Authorization',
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
    if (url.pathname === '/podium/events' || url.pathname.startsWith('/podium/events/')) return await savedEvents(request, url, env);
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

// ---------- saved events (staff only) ----------
const EVENT_ID = /^[a-z0-9]{8,32}$/;
// pictures an event can carry: player photos and Discord pictures by slot, the logo,
// and part pictures that were added in a browser (so other devices get them too)
const EVENT_IMG = /^(?:(?:photo|avatar):[0-3]|logo|(?:part|color):[a-z0-9:._-]{1,160})$/;
const MAX_EVENT_BYTES = 1024 * 1024;     // the event's text: 1 MB is far more than it needs
const MAX_IMG_BYTES = 20 * 1024 * 1024;  // one picture
const MAX_WRONG_TRIES = 8;               // wrong master keys from one address ...
const LOCKOUT_SECONDS = 15 * 60;         // ... locks that address out this long
const goodKeys = new Map();              // sha256(key) -> time it was last confirmed

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Returns null when the key is good, otherwise the Response to send back.
async function checkMasterKey(request, env) {
  if (!env.EVENTS) return json({ error: 'Saved events are not set up on the Worker (the EVENTS storage is missing).' }, 500);
  const bearer = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('Authorization') || '');
  if (bearer) return await checkDeviceToken(bearer[1], env);
  if (!env.STAFF) return json({ error: 'Saved events are not set up on the Worker (the STAFF link is missing).' }, 500);
  const key = String(request.headers.get('X-Master-Key') || '').trim();
  if (!key) return json({ error: 'Enter the staff master key.' }, 401);
  const hash = await sha256Hex(key);
  const seen = goodKeys.get(hash);
  if (seen && Date.now() - seen < 10 * 60 * 1000) return null; // confirmed in the last 10 minutes
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const failKey = 'fail:' + ip;
  const fails = Number(await env.EVENTS.get(failKey)) || 0;
  if (fails >= MAX_WRONG_TRIES) return json({ error: 'Too many wrong master keys. Try again in 15 minutes.' }, 429);
  const r = await env.STAFF.fetch('https://challonge-proxy/flags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Master-Key': key },
    body: JSON.stringify({ verify: true }),
  });
  if (r.ok) {
    goodKeys.set(hash, Date.now());
    if (fails) await env.EVENTS.delete(failKey);
    return null;
  }
  if (r.status === 403 || r.status === 401) {
    await env.EVENTS.put(failKey, String(fails + 1), { expirationTtl: LOCKOUT_SECONDS });
    return json({ error: 'That master key was not accepted.' }, 403);
  }
  return json({ error: `Could not check the master key (the staff server said ${r.status}).` }, 502);
}

// A BLAST-Tools device that is signed in (the site's password lock) may use saved events.
async function checkDeviceToken(token, env) {
  if (!env.DB) return json({ error: 'Saved events are not set up on the Worker (the DB link is missing).' }, 500);
  const hash = 'dev:' + await sha256Hex(token);
  const seen = goodKeys.get(hash);
  if (seen && Date.now() - seen < 10 * 60 * 1000) return null;
  const r = await env.DB.fetch('https://ncblast-db/session', { headers: { Authorization: 'Bearer ' + token } });
  if (r.ok) { goodKeys.set(hash, Date.now()); return null; }
  if (r.status === 401) return json({ error: 'This device is not signed in to the tools site.', needsLogin: true }, 401);
  return json({ error: `Could not check this device's sign-in (the database said ${r.status}).` }, 502);
}

async function savedEvents(request, url, env) {
  const denied = await checkMasterKey(request, env);
  if (denied) return denied;
  const m = request.method;
  const parts = url.pathname.replace(/^\/podium\/events\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'verify' && parts.length === 1) return json({ ok: true });
  if (!parts.length && m === 'GET') return await listEvents(env);
  const id = parts[0] || '';
  if (!EVENT_ID.test(id)) return json({ error: 'Bad event id.' }, 400);
  if (parts.length === 1) {
    if (m === 'GET') return await getEvent(env, id);
    if (m === 'PUT') return await putEvent(request, env, id);
    if (m === 'DELETE') return await deleteEvent(env, id);
  }
  if (parts.length === 3 && parts[1] === 'img') {
    let key = '';
    try { key = decodeURIComponent(parts[2]); } catch (e) {}
    if (!EVENT_IMG.test(key)) return json({ error: 'That picture can not be saved with an event.' }, 400);
    if (m === 'GET') return await getEventImage(env, id, key);
    if (m === 'PUT') return await putEventImage(request, env, id, key);
  }
  return json({ error: 'unknown saved-event route' }, 404);
}

async function listAllKeys(env, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await env.EVENTS.list({ prefix, cursor });
    out.push(...page.keys);
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}

async function listEvents(env) {
  const keys = await listAllKeys(env, 'ev:');
  const events = keys.map((k) => ({ id: k.name.slice(3), ...(k.metadata || {}) }))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return json({ ok: true, events });
}

async function getEvent(env, id) {
  const ev = await env.EVENTS.get('ev:' + id, { type: 'json' });
  if (!ev) return json({ error: 'That saved event does not exist (it may have been deleted).' }, 404);
  return json({ ok: true, ...ev });
}

async function putEvent(request, env, id) {
  const text = await request.text();
  if (text.length > MAX_EVENT_BYTES) return json({ error: 'This event is too big to save.' }, 413);
  let body;
  try { body = JSON.parse(text); } catch (e) { return json({ error: 'Bad request.' }, 400); }
  const name = String(body && body.name || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
  if (!name) return json({ error: 'Give the event a name.' }, 400);
  const state = body.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return json({ error: 'Missing event details.' }, 400);
  const images = {};
  for (const [k, at] of Object.entries(body.images && typeof body.images === 'object' ? body.images : {})) {
    if (EVENT_IMG.test(k)) images[k] = Number(at) || 0;
  }
  const updatedAt = Date.now();
  const meta = {
    name,
    event: String(state.event || '').slice(0, 80),
    date: String(state.date || '').slice(0, 10),
    updatedAt,
  };
  await env.EVENTS.put('ev:' + id, JSON.stringify({ id, name, state, images, updatedAt }), { metadata: meta });
  // remove pictures the event no longer has
  const stored = await listAllKeys(env, `img:${id}:`);
  await Promise.all(stored.filter((k) => !(k.name.slice(`img:${id}:`.length) in images)).map((k) => env.EVENTS.delete(k.name)));
  return json({ ok: true, id, updatedAt });
}

async function deleteEvent(env, id) {
  const stored = await listAllKeys(env, `img:${id}:`);
  await Promise.all(stored.map((k) => env.EVENTS.delete(k.name)));
  await env.EVENTS.delete('ev:' + id);
  return json({ ok: true });
}

async function getEventImage(env, id, key) {
  const r = await env.EVENTS.getWithMetadata(`img:${id}:${key}`, { type: 'arrayBuffer' });
  if (!r || !r.value) return json({ error: 'Picture not found.' }, 404);
  const type = (r.metadata && r.metadata.type) || 'image/png';
  return new Response(r.value, { headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'no-store' } });
}

async function putEventImage(request, env, id, key) {
  const type = String(request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!/^image\/[a-z0-9.+-]+$/.test(type)) return json({ error: 'That is not a picture.' }, 400);
  const buf = await request.arrayBuffer();
  if (!buf.byteLength) return json({ error: 'The picture is empty.' }, 400);
  if (buf.byteLength > MAX_IMG_BYTES) return json({ error: 'That picture is too big to save (over 20 MB).' }, 413);
  await env.EVENTS.put(`img:${id}:${key}`, buf, { metadata: { type } });
  return json({ ok: true });
}

// Standalone Worker entry point
export default {
  async fetch(request, env, ctx) {
    return (await handlePodium(request, env, ctx)) || json({ ok: true, service: 'ncbl-podium' });
  },
};
