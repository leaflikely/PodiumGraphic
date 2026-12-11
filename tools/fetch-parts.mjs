// Fills parts/ with a picture (and every color) of each Beyblade X part, using the ncbl-podium Worker.
// Run by the "Fetch part pictures" GitHub job. Pictures are shrunk to 512px webp to keep the site light.
//
// Settings (environment variables, all optional):
//   PODIUM_WORKER  Worker address (default: https://ncbl-podium.danny61734.workers.dev)
//   REFRESH        "true" = look up every part again, even ones already checked
//   ONLY           comma-separated part names to look up (e.g. "Wizard Rod, 3-60")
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

const report = { checked: 0, newMain: 0, newColors: 0, notFound: [], failed: [], bgFixed: await fixOldBackgrounds() };
let n = 0;
for (const p of parts) {
  n++;
  const id = norm(p.name);
  const entry = manifest.parts[id] || { name: p.name, main: null, colors: [] };
  manifest.parts[id] = entry;
  if (entry.wikiChecked && !REFRESH && !ONLY.length) continue;
  report.checked++;
  console.log(`[${n}/${parts.length}] ${p.name} (${p.type})`);
  const q = `type=${p.type}&name=${encodeURIComponent(p.name)}`;
  const have = new Set();
  for (const f of [entry.main, ...(entry.colors || []).map(c => c.file)].filter(Boolean)) {
    try { have.add(hash(fs.readFileSync(path.join(PARTS_DIR, f)))); } catch (e) {}
  }
  try {
    // main picture
    if (!entry.main) {
      const r = await get(`${WORKER}/podium/wiki?${q}`);
      if (r && r.ok) {
        const out = await shrink(await r.arrayBuffer());
        const file = `wiki/${slug(p.name)}.webp`;
        fs.writeFileSync(path.join(PARTS_DIR, file), out);
        entry.main = file; have.add(hash(out)); report.newMain++;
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
        if (have.has(h)) continue; // same picture as one we already have
        have.add(h);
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
  `- Older pictures with their background removed: **${report.bgFixed}**`,
  `- Not found on the wiki (${report.notFound.length}): ${report.notFound.join(', ') || 'none'}`,
  `- Errors, will retry next run (${report.failed.length}): ${report.failed.join(', ') || 'none'}`,
].join('\n');
console.log('\n' + summary);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
// parts that errored are not marked checked, so the next run tries them again
for (const name of report.failed) { const e = manifest.parts[norm(name)]; if (e) delete e.wikiChecked; }
saveManifest();
