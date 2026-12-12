// Fills parts/ with a picture (and every color) of each Beyblade X part, using the ncbl-podium Worker.
// Run by the "Fetch part pictures" GitHub job. Pictures are shrunk to 512px webp to keep the site light.
//
// Settings (environment variables, all optional):
//   PODIUM_WORKER  Worker address (default: https://ncbl-podium.danny61734.workers.dev)
//   REFRESH        "true" = look up every part again, even ones already checked
//   ONLY           comma-separated part names to look up (e.g. "Wizard Rod, 3-60")
//   CLEAN          "true" = clean pull: delete every wiki picture first, then download them all fresh
//                  (pictures in parts/cx, which come from NC BLAST, are kept)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { clearBackground } from './clear-bg.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PARTS_DIR = path.join(ROOT, 'parts');
const WIKI_DIR = path.join(PARTS_DIR, 'wiki');
const MANIFEST = path.join(PARTS_DIR, 'manifest.json');
const WORKER = (process.env.PODIUM_WORKER || 'https://ncbl-podium.danny61734.workers.dev').replace(/\/+$/, '');
const REFRESH = String(process.env.REFRESH || '').toLowerCase() === 'true';
const ONLY = String(process.env.ONLY || '').split(',').map(s => s.trim()).filter(Boolean);
const CLEAN = String(process.env.CLEAN || '').toLowerCase() === 'true';
const MAX_COLORS = 16;
const PAUSE_MS = 300; // be gentle with the wiki

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- the parts list: read straight from the app, so it always matches the picker ----
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const line = html.split('\n').find(l => l.startsWith('const NCB = '));
if (!line) throw new Error('Could not find the parts list (const NCB = ...) in index.html');
const NCB = JSON.parse(line.slice('const NCB = '.length).replace(/;\s*$/, ''));
const uniq = (...lists) => [...new Set([].concat(...lists))];
// same extra CX pieces as the app (from NC BLAST's CX picture guide)
const CX = uniq(NCB.CX_CHIPS, NCB.CX_BLADES, NCB.CXE_BLADES, ['Delta', 'Hurricane', 'Tread', 'Whip'],
  NCB.CXE_OVER_BLADES, ['Outer', 'Peak', 'Tough'], NCB.CX_ASSISTS, ['Gravity', 'Odd', 'Quell']).filter(n => n !== 'Standard');
const notStandard = new Set([...NCB.CROSSOVER_BLADES, ...CX]);
let parts = [
  ...NCB.DEFAULT_PARTS.blades.filter(n => !notStandard.has(n)).map(name => ({ name, type: 'blade' })),
  ...NCB.CROSSOVER_BLADES.map(name => ({ name, type: 'blade' })),
  ...CX.map(name => ({ name, type: 'blade' })),
  ...NCB.DEFAULT_PARTS.ratchets.map(name => ({ name, type: 'ratchet' })),
  ...NCB.DEFAULT_PARTS.bits.map(name => ({ name, type: 'bit' })),
];
const seen = new Set();
parts = parts.filter(p => (seen.has(norm(p.name)) ? false : seen.add(norm(p.name))));
if (ONLY.length) parts = parts.filter(p => ONLY.some(o => norm(o) === norm(p.name)));

// ---- manifest ----
fs.mkdirSync(WIKI_DIR, { recursive: true });
const manifest = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : { version: 1, parts: {} };
manifest.parts = manifest.parts || {};
const saveManifest = () => {
  manifest.updated = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + '\n');
};

async function get(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (r.status === 404 || r.status === 400) return r;
      if (r.ok) return r;
    } catch (e) { /* retry */ }
    await sleep(1500 * (attempt + 1));
  }
  return null;
}
// Shrink to 512px webp, and remove a solid (e.g. white) background if the picture has one.
async function shrink(buf) {
  const { data, info } = await sharp(Buffer.from(buf)).rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  clearBackground(data, info.width, info.height);
  return sharp(data, { raw: info }).webp({ quality: 85, alphaQuality: 90 }).toBuffer();
}
// One-time pass over pictures saved before backgrounds were removed automatically.
const BG_VERSION = 1;
async function fixOldBackgrounds() {
  if ((manifest.bgVersion || 0) >= BG_VERSION) return 0;
  let fixed = 0;
  const files = new Set();
  for (const e of Object.values(manifest.parts)) {
    if (e.main) files.add(e.main);
    for (const c of e.colors || []) files.add(c.file);
  }
  for (const f of files) {
    const full = path.join(PARTS_DIR, f);
    if (!fs.existsSync(full)) continue;
    const { data, info } = await sharp(full).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (!clearBackground(data, info.width, info.height)) continue;
    fs.writeFileSync(full, await sharp(data, { raw: info }).webp({ quality: 85, alphaQuality: 90 }).toBuffer());
    fixed++;
  }
  manifest.bgVersion = BG_VERSION;
  return fixed;
}
const hash = (b) => crypto.createHash('sha1').update(b).digest('hex');
// A tiny 32x32 version of a picture, used to spot pictures that look the same even when the files differ
// (the same wiki picture saved twice, or a wiki copy of a picture that came from NC BLAST).
async function looks(buf) {
  // laid over plain grey first: see-through pixels can hold leftover colors that don't show
  return sharp(buf).flatten({ background: '#808080' }).resize(32, 32, { fit: 'contain', background: '#808080' }).removeAlpha().raw().toBuffer();
}
function sameLook(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
  return d / a.length < 6; // average difference per pixel channel, out of 255
}

// Clean pull: forget every wiki picture so the run below downloads them all fresh.
let cleaned = 0;
if (CLEAN) {
  if (fs.existsSync(WIKI_DIR)) for (const f of fs.readdirSync(WIKI_DIR)) { fs.unlinkSync(path.join(WIKI_DIR, f)); cleaned++; }
  for (const e of Object.values(manifest.parts)) {
    e.colors = [];
    if (e.main && e.main.startsWith('wiki/')) e.main = null;
    delete e.wikiChecked;
  }
  console.log(`Clean pull: deleted ${cleaned} wiki pictures.`);
}

const report = { checked: 0, newMain: 0, newColors: 0, skippedSame: 0, notFound: [], failed: [], bgFixed: CLEAN ? 0 : await fixOldBackgrounds() };
if (CLEAN) manifest.bgVersion = BG_VERSION; // fresh downloads already get their background removed
let n = 0;
for (const p of parts) {
  n++;
  const id = norm(p.name);
  const entry = manifest.parts[id] || { name: p.name, main: null, colors: [] };
  manifest.parts[id] = entry;
  if (entry.wikiChecked && !REFRESH && !CLEAN && !ONLY.length) continue;
  report.checked++;
  console.log(`[${n}/${parts.length}] ${p.name} (${p.type})`);
  const q = `type=${p.type}&name=${encodeURIComponent(p.name)}`;
  const have = new Set(), seen = [];
  for (const f of [entry.main, ...(entry.colors || []).map(c => c.file)].filter(Boolean)) {
    try { const b = fs.readFileSync(path.join(PARTS_DIR, f)); have.add(hash(b)); seen.push(await looks(b)); } catch (e) {}
  }
  try {
    // main picture
    if (!entry.main) {
      const r = await get(`${WORKER}/podium/wiki?${q}`);
      if (r && r.ok) {
        const out = await shrink(await r.arrayBuffer());
        const file = `wiki/${slug(p.name)}.webp`;
        fs.writeFileSync(path.join(PARTS_DIR, file), out);
        entry.main = file; have.add(hash(out)); seen.push(await looks(out)); report.newMain++;
      } else if (r && r.status === 404) report.notFound.push(p.name);
      else report.failed.push(p.name);
      await sleep(PAUSE_MS);
    }
    // every color
    const rc = await get(`${WORKER}/podium/wiki-colors?${q}`);
    if (rc && rc.ok) {
      const list = ((await rc.json()).colors || []).slice(0, MAX_COLORS);
      entry.colors = entry.colors || [];
      for (const c of list) {
        const ri = await get(`${WORKER}/podium/img?url=${encodeURIComponent(c.url)}`);
        await sleep(PAUSE_MS);
        if (!ri || !ri.ok) continue;
        const out = await shrink(await ri.arrayBuffer());
        const h = hash(out);
        if (have.has(h)) continue; // same file as one we already have
        const lk = await looks(out);
        if (seen.some(s => sameLook(s, lk))) { report.skippedSame++; continue; } // looks the same as one we have
        have.add(h); seen.push(lk);
        const file = `wiki/${slug(p.name)}--${h.slice(0, 8)}.webp`;
        fs.writeFileSync(path.join(PARTS_DIR, file), out);
        entry.colors.push({ file, caption: c.caption || '' });
        report.newColors++;
      }
    }
    entry.wikiChecked = new Date().toISOString().slice(0, 10);
  } catch (e) {
    console.log('  problem:', e.message);
    report.failed.push(p.name);
  }
  if (report.checked % 20 === 0) saveManifest(); // keep progress if the job is stopped
}
saveManifest();

const summary = [
  '## Part pictures',
  `- Parts looked up: **${report.checked}** of ${parts.length}`,
  `- New main pictures: **${report.newMain}**`,
  `- New colors: **${report.newColors}**`,
  `- Colors skipped because they look the same as one already saved: **${report.skippedSame}**`,
  ...(CLEAN ? [`- Clean pull: deleted **${cleaned}** old wiki pictures first`] : []),
  `- Older pictures with their background removed: **${report.bgFixed}**`,
  `- Not found on the wiki (${report.notFound.length}): ${report.notFound.join(', ') || 'none'}`,
  `- Errors, will retry next run (${report.failed.length}): ${report.failed.join(', ') || 'none'}`,
].join('\n');
console.log('\n' + summary);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
// parts that errored are not marked checked, so the next run tries them again
for (const name of report.failed) { const e = manifest.parts[norm(name)]; if (e) delete e.wikiChecked; }
saveManifest();
// Shared defaults that point at a picture that no longer exists go back to the part's main picture.
const DEFAULTS = path.join(PARTS_DIR, 'defaults.json');
if (fs.existsSync(DEFAULTS)) {
  const d = JSON.parse(fs.readFileSync(DEFAULTS, 'utf8'));
  let dropped = 0;
  for (const [id, v] of Object.entries(d.parts || {})) {
    if (v.key && v.key.startsWith('site:') && !fs.existsSync(path.join(PARTS_DIR, v.key.slice(5)))) { delete d.parts[id]; dropped++; }
  }
  if (dropped) { fs.writeFileSync(DEFAULTS, JSON.stringify(d, null, 1) + '\n'); console.log(`Reset ${dropped} defaults whose picture is gone.`); }
}
