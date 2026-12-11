// Removes a solid background (white or one flat color) from a picture.
// Same code is copied into index.html (search for "clearBackground"), keep the two in step.
//
// data: RGBA bytes (Uint8Array / Uint8ClampedArray), changed in place. Returns true if it removed a background.
// How: finds the color most of the picture's edge shares, then clears every pixel that is connected to
// the edge and close to that color. Pixels a little further from it fade out, so edges stay smooth.
export function clearBackground(data, w, h) {
  const at = (x, y) => (y * w + x) * 4;
  const edge = [];
  for (let x = 0; x < w; x++) edge.push(at(x, 0), at(x, h - 1));
  for (let y = 1; y < h - 1; y++) edge.push(at(0, y), at(w - 1, y));
  const solid = edge.filter(i => data[i + 3] > 200);
  if (solid.length < edge.length * 0.3) return false; // already see-through
  // most common edge color (rounded so near-identical shades count together)
  const tally = new Map();
  for (const i of solid) {
    const k = (data[i] >> 3) << 10 | (data[i + 1] >> 3) << 5 | (data[i + 2] >> 3);
    tally.set(k, (tally.get(k) || 0) + 1);
  }
  let best = 0, bestN = 0;
  for (const [k, n] of tally) if (n > bestN) { best = k; bestN = n; }
  const bg = [((best >> 10) & 31) * 8 + 4, ((best >> 5) & 31) * 8 + 4, (best & 31) * 8 + 4];
  const dist = (i) => Math.max(Math.abs(data[i] - bg[0]), Math.abs(data[i + 1] - bg[1]), Math.abs(data[i + 2] - bg[2]));
  const CLEAR = 22, FADE = 46; // up to CLEAR: fully removed; CLEAR..FADE: partly see-through
  const nearBg = solid.filter(i => dist(i) <= FADE).length;
  if (nearBg < edge.length * 0.4) return false; // edge is not one flat color: leave the picture alone
  // flood fill from the edge through background-colored pixels
  const seen = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0, tail = 0;
  for (const i of edge) { const p = i >> 2; if (!seen[p] && data[i + 3] > 0 && dist(i) <= FADE) { seen[p] = 1; queue[tail++] = p; } }
  while (head < tail) {
    const p = queue[head++];
    const i = p * 4;
    const d = dist(i);
    const a = d <= CLEAR ? 0 : Math.round(255 * (d - CLEAR) / (FADE - CLEAR));
    if (a < data[i + 3]) data[i + 3] = a;
    if (d > CLEAR) continue; // a fading pixel is the border of the part: do not spread past it
    const x = p % w, y = (p - x) / w;
    const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
    for (const q of nb) {
      if (q < 0 || seen[q]) continue;
      seen[q] = 1;
      if (dist(q * 4) <= FADE) queue[tail++] = q;
    }
  }
  return true;
}
