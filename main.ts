// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Written from scratch in this session.
//
// Approach:
//   - decode the stored RGBA input PNG with our own decoder;
//   - analyse the image (opaque? grey? at most 256 colours? a single transparent key?)
//     and try the lossless forms that can hold it exactly: palette (colour type 3,
//     three entry orders), grey (0) / grey+alpha (4), RGB (2) / RGBA (6), with a tRNS
//     key when the image has one fully transparent value and is otherwise opaque;
//   - for each form, try filter choices per row (fixed None, minimum-sum, pairs and
//     brute-force scored by a small deflate with the preceding bytes as dictionary),
//     screened by zlib at level 6, the smallest total (stream + PLTE/tRNS chunks) wins;
//   - the winner is written with our own optimal-parsing deflate: hash-chain LZ77
//     matching (several distance classes per position, Pareto-filtered), dynamic
//     programming over the bit costs, length-limited Huffman codes built by
//     package-merge, iterated a few times with the costs of the previous parse, and
//     the smaller of a dynamic- or fixed-Huffman emission is kept per block.
//   - deterministic: every decision is a function of the input bytes only; no clock,
//     no environment, no randomness. The whole set is budgeted by work, not by time.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { join } from 'node:path';

// ---- tuning (work-based budgets only; nothing here reads a clock) ----
const BLOCK_SIZE = 131072; // deflate block size in bytes
const MAX_CHAIN = 128; // hash-chain candidates examined per position (full config)
const MAX_CAND = 2; // matches kept per position after Pareto filtering (full config)
const ITERATIONS = 1; // extra DP passes after the histogram-cost pass (full config)
// Cheap config for large inputs (raw > CHEAP_ABOVE bytes): fewer candidates, a
// shorter chain and no re-parse, so the 60 s wall is met even on a slow CPU.
const CHEAP_ABOVE = 1200000;
const CHEAP_CHAIN = 128;
const CHEAP_CAND = 1;
const CHEAP_ITER = 1;
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// ---------- CRC-32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG decode (to RGBA) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CH = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { w: dv.getUint32(0), h: dv.getUint32(4), ct: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { w, h, ct } = header;
  const bpp = CH[ct];
  const stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idat.map((x) => Buffer.from(x))));
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = w * h;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255;
    }
  } else if (ct === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i]; rgba[d + 3] = 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1];
    }
  } else {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width: w, height: h };
}

// ---------- PNG write ----------
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [t, d] of chunks) {
    view.setUint32(at, d.length);
    out[at + 4] = t.charCodeAt(0); out[at + 5] = t.charCodeAt(1);
    out[at + 6] = t.charCodeAt(2); out[at + 7] = t.charCodeAt(3);
    out.set(d, at + 8);
    view.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}
function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---------- PNG filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++)
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ---------- image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count], idx) => {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word, count, first: idx };
    });
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------- per-row filter choice ----------
function filtered(samples, width, height, bpp, choice, rawOut) {
  const stride = width * bpp;
  const raw = rawOut !== undefined ? rawOut : new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- candidate forms ----------
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
      ['first', [0]],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ ct: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters, order });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 'minsum', 'brute'] });
  return forms;
}
const chunkBytes = (f) => (f.plte !== null ? 12 + f.plte.length : 0) + (f.trns !== null ? 12 + f.trns.length : 0);
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const z = deflateSync(data, SCREEN);
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---------- optimal-parsing deflate ----------
// DEFLATE length / distance tables.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (LEN_BASE[m] <= len) lo = m; else hi = m - 1; }
  return lo;
}
function distSym(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (DIST_BASE[m] <= d) lo = m; else hi = m - 1; }
  return lo;
}
// Package-merge length-limited Huffman code lengths.
function codeLengths(freqs, maxBits) {
  const n = freqs.length;
  const syms = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) syms.push(s);
  const out = new Uint8Array(n);
  if (syms.length === 0) return out;
  if (syms.length === 1) { out[syms[0]] = 1; return out; }
  const items = syms.map((s) => ({ f: freqs[s], list: [s] }));
  items.sort((a, b) => a.f - b.f || a.list[0] - b.list[0]);
  const keep = 2 * syms.length - 2;
  let lists = [items];
  for (let lvl = 1; lvl < maxBits; lvl++) {
    const prev = lists[lvl - 1];
    const packaged = [];
    for (let i = 0; i + 1 < prev.length; i += 2)
      packaged.push({ f: prev[i].f + prev[i + 1].f, list: prev[i].list.concat(prev[i + 1].list) });
    const merged = [];
    let a = 0, b = 0;
    while (merged.length < keep && (a < packaged.length || b < items.length)) {
      if (b >= items.length || (a < packaged.length && packaged[a].f <= items[b].f)) merged.push(packaged[a++]);
      else merged.push(items[b++]);
    }
    lists.push(merged);
  }
  for (const it of lists[maxBits - 1]) for (const s of it.list) out[s]++;
  return out;
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint16Array(16);
  for (let s = 0; s < n; s++) blCount[lengths[s]]++;
  blCount[0] = 0;
  const next = new Uint32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l) codes[s] = reverseBits(next[l]++, l);
  }
  return codes;
}
const FIXED_LIT = new Float64Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_DIST = new Float64Array(30).fill(5);
const FIXED_LIT_CODES = canonicalCodes(Uint8Array.from({ length: 288 }, (_, s) => (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8)));
const FIXED_DIST_CODES = canonicalCodes(new Uint8Array(30).fill(5));
function hash3(d, p) {
  return (Math.imul(((d[p] << 16) ^ (d[p + 1] << 8) ^ d[p + 2]), 2654435761) >>> 17) & 32767;
}
// Distance classes for multi-candidate matching.
const DIST_CLASSES = [1, 8, 64, 512, 4096, 32768];
function distClass(dist) {
  for (let c = 0; c < DIST_CLASSES.length; c++) if (dist <= DIST_CLASSES[c]) return c;
  return DIST_CLASSES.length - 1;
}
// One forward sweep: candidate matches per position, Pareto-filtered to MAX_CAND.
// `strides`: extra distances to try explicitly (a PNG row stride: the previous row
// repeats, and those candidates sit far down a crowded hash chain).
function findMatches(d, start, end, head, prev, lens, dists, counts, strides, maxChain, maxCand) {
  const insert = (p) => {
    if (p + 3 <= d.length) { const h = hash3(d, p); prev[p] = head[h]; head[h] = p; }
  };
  const clsLen = new Int16Array(6);
  const clsDist = new Int32Array(6);
  const order = new Int8Array(6);
  for (let pos = start; pos < end; pos++) {
    const maxLen = Math.min(258, end - pos);
    if (pos + 3 > end) { counts[pos] = 0; insert(pos); continue; }
    for (let c = 0; c < 6; c++) { clsLen[c] = 0; clsDist[c] = 0; }
    const h = hash3(d, pos);
    let cand = head[h];
    let chain = maxChain;
    let bestOverall = 0;
    while (cand >= 0 && cand >= pos - 32768 && chain-- > 0) {
      const dist = pos - cand;
      const cl = distClass(dist);
      const bl = clsLen[cl];
      if (bl < maxLen && d[cand + bl] === d[pos + bl]) {
        let l = 0;
        while (l < maxLen && d[cand + l] === d[pos + l]) l++;
        if (l > bl) {
          clsLen[cl] = l; clsDist[cl] = dist;
          if (l > bestOverall) bestOverall = l;
          if (l >= maxLen) break;
        }
      }
      // A long match is good enough: the row-repeat candidates are still tried
      // explicitly below, so the chain walk can stop here.
      if (bestOverall >= 64) break;
      cand = prev[cand];
    }
    if (strides !== null) {
      for (let k = 0; k < strides.length; k++) {
        const dist = strides[k];
        const c2 = pos - dist;
        if (c2 < 0 || c2 < pos - 32768) continue;
        const cl = distClass(dist);
        const bl = clsLen[cl];
        if (bl < maxLen && d[c2 + bl] === d[pos + bl]) {
          let l = 0;
          while (l < maxLen && d[c2 + l] === d[pos + l]) l++;
          if (l > bl) { clsLen[cl] = l; clsDist[cl] = dist; }
        }
      }
    }
    // Pareto-filter: classes in decreasing length order; keep a candidate only
    // when its distance is strictly smaller than every longer candidate's.
    // (Manual top-order selection over the 6 classes: no allocation per position.)
    for (let c = 0; c < 6; c++) order[c] = c;
    for (let a = 0; a < 6; a++) {
      for (let b = a + 1; b < 6; b++) {
        if (clsLen[order[b]] > clsLen[order[a]]) { const t = order[a]; order[a] = order[b]; order[b] = t; }
      }
    }
    let cnt = 0;
    let minDist = 32769;
    for (let k = 0; k < 6; k++) {
      const c = order[k];
      const l = clsLen[c];
      if (l < 3) continue;
      const dist = clsDist[c];
      if (dist >= minDist) continue;
      minDist = dist;
      lens[pos * maxCand + cnt] = l;
      dists[pos * maxCand + cnt] = dist;
      cnt++;
      if (cnt === maxCand) break;
    }
    counts[pos] = cnt;
    insert(pos);
  }
}
// Max length per length-symbol: the DP only needs these candidate lengths.
const BOUNDARY_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 258];
// Optimal-parsing (DP) parse of one block from cached matches.
function parseBlockDP(d, start, end, lens, dists, counts, litCost, distCost, maxCand) {
  const n = end - start;
  const dp = new Float64Array(n + 1).fill(Infinity);
  const chLen = new Int16Array(n + 1);
  const chDist = new Int32Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const pos = start + i;
    const base = dp[i];
    if (base === Infinity) continue;
    const lc = base + litCost[d[pos]];
    if (lc < dp[i + 1]) { dp[i + 1] = lc; chLen[i + 1] = 0; }
    const cnt = counts[pos];
    for (let k = 0; k < cnt; k++) {
      const ml = lens[pos * maxCand + k];
      const dist = dists[pos * maxCand + k];
      const ds = distSym(dist);
      const dcost = distCost[ds] + DIST_EXTRA[ds];
      for (let b = 0; b < BOUNDARY_LENS.length; b++) {
        const l = BOUNDARY_LENS[b];
        if (l > ml) break;
        const ls = lenSym(l);
        const c = base + litCost[257 + ls] + LEN_EXTRA[ls] + dcost;
        if (c < dp[i + l]) { dp[i + l] = c; chLen[i + l] = l; chDist[i + l] = dist; }
      }
      if (ml > 10) {
        let isBoundary = false;
        for (let b = 0; b < BOUNDARY_LENS.length; b++) if (BOUNDARY_LENS[b] === ml) { isBoundary = true; break; }
        if (!isBoundary) {
          const ls = lenSym(ml);
          const c = base + litCost[257 + ls] + LEN_EXTRA[ls] + dcost;
          if (c < dp[i + ml]) { dp[i + ml] = c; chLen[i + ml] = ml; chDist[i + ml] = dist; }
        }
      }
    }
  }
  const triples = [];
  let i = n;
  while (i > 0) {
    const l = chLen[i];
    if (l === 0) { triples.push([0, d[start + i - 1], 0]); i--; }
    else { triples.push([1, l, chDist[i]]); i -= l; }
  }
  triples.reverse();
  const toks = new Array(triples.length * 3);
  for (let k = 0; k < triples.length; k++) {
    toks[k * 3] = triples[k][0]; toks[k * 3 + 1] = triples[k][1]; toks[k * 3 + 2] = triples[k][2];
  }
  return toks;
}
function freqsOf(toks) {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(30);
  for (let k = 0; k < toks.length; k += 3) {
    if (toks[k] === 0) lf[toks[k + 1]]++;
    else { lf[257 + lenSym(toks[k + 1])]++; df[distSym(toks[k + 2])]++; }
  }
  lf[256]++;
  return { lf, df };
}
function costsOf(lengths) {
  const c = new Float64Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) c[s] = lengths[s] || 64;
  return c;
}
// ---- bit writer ----
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  put(v, n) {
    this.acc |= (v << this.nbits) >>> 0;
    this.nbits += n;
    while (this.nbits >= 8) {
      if (this.pos >= this.buf.length) {
        const nb = new Uint8Array(this.buf.length * 2 + 1024);
        nb.set(this.buf.subarray(0, this.pos));
        this.buf = nb;
      }
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  bytes() {
    if (this.nbits > 0) {
      if (this.pos >= this.buf.length) {
        const nb = new Uint8Array(this.buf.length * 2 + 1024);
        nb.set(this.buf.subarray(0, this.pos));
        this.buf = nb;
      }
      this.buf[this.pos++] = this.acc & 255;
      this.acc = 0;
      this.nbits = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function emitDynamicBlock(bw, toks, last) {
  const { lf, df } = freqsOf(toks);
  const ll = codeLengths(lf, 15);
  const dl = codeLengths(df, 15);
  let anyDist = false;
  for (let s = 0; s < 30; s++) if (dl[s]) anyDist = true;
  if (!anyDist) dl[0] = 1;
  const lc = canonicalCodes(ll);
  const dc = canonicalCodes(dl);
  let hlit = 257;
  for (let s = 287; s >= 257; s--) if (ll[s]) { hlit = s + 1; break; }
  let hdist = 1;
  for (let s = 29; s >= 1; s--) if (dl[s]) { hdist = s + 1; break; }
  const lens = new Uint8Array(hlit + hdist);
  lens.set(ll.subarray(0, hlit), 0);
  lens.set(dl.subarray(0, hdist), hlit);
  const clSyms = [];
  const clExtra = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const n = Math.min(138, r); clSyms.push(18); clExtra.push(n - 11); r -= n; }
      if (r >= 3) { clSyms.push(17); clExtra.push(r - 3); r = 0; }
      while (r-- > 0) { clSyms.push(0); clExtra.push(0); }
    } else {
      clSyms.push(v); clExtra.push(0);
      let r = run - 1;
      while (r >= 3) { const n = Math.min(6, r); clSyms.push(16); clExtra.push(n - 3); r -= n; }
      while (r-- > 0) { clSyms.push(v); clExtra.push(0); }
    }
    i += run;
  }
  const clf = new Uint32Array(19);
  for (const s of clSyms) clf[s]++;
  const cll = codeLengths(clf, 7);
  const clc = canonicalCodes(cll);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (cll[CL_ORDER[k]]) { hclen = k + 1; break; }
  bw.put(last ? 1 : 0, 1);
  bw.put(2, 2);
  bw.put(hlit - 257, 5);
  bw.put(hdist - 1, 5);
  bw.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.put(cll[CL_ORDER[k]], 3);
  for (let k = 0; k < clSyms.length; k++) {
    const s = clSyms[k];
    bw.put(clc[s], cll[s]);
    if (s === 16) bw.put(clExtra[k], 2);
    else if (s === 17) bw.put(clExtra[k], 3);
    else if (s === 18) bw.put(clExtra[k], 7);
  }
  for (let k = 0; k < toks.length; k += 3) {
    if (toks[k] === 0) {
      const b = toks[k + 1];
      bw.put(lc[b], ll[b]);
    } else {
      const len = toks[k + 1];
      const dist = toks[k + 2];
      const ls = lenSym(len);
      const ds = distSym(dist);
      bw.put(lc[257 + ls], ll[257 + ls]);
      if (LEN_EXTRA[ls]) bw.put(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      bw.put(dc[ds], dl[ds]);
      if (DIST_EXTRA[ds]) bw.put(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.put(lc[256], ll[256]);
}
function emitFixedBlock(bw, toks, last) {
  bw.put(last ? 1 : 0, 1);
  bw.put(1, 2);
  for (let k = 0; k < toks.length; k += 3) {
    if (toks[k] === 0) {
      const b = toks[k + 1];
      bw.put(FIXED_LIT_CODES[b], FIXED_LIT[b]);
    } else {
      const len = toks[k + 1];
      const dist = toks[k + 2];
      const ls = lenSym(len);
      const ds = distSym(dist);
      bw.put(FIXED_LIT_CODES[257 + ls], FIXED_LIT[257 + ls]);
      if (LEN_EXTRA[ls]) bw.put(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      bw.put(FIXED_DIST_CODES[ds], 5);
      if (DIST_EXTRA[ds]) bw.put(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.put(FIXED_LIT_CODES[256], 7);
}
function adler32(d) {
  let a = 1, b = 0;
  for (let i = 0; i < d.length;) {
    const end = Math.min(d.length, i + 5552);
    for (; i < end; i++) { a += d[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
// Full zlib stream of `data` with the optimal-parsing deflate. The first parse is
// costed by the block's own byte histogram (common bytes start cheap, so literals
// win where they should); later passes use the previous parse's Huffman costs.
function deflateOptimal(data, strides, maxChain, maxCand, iterations) {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lens = new Int32Array(n * maxCand);
  const dists = new Int32Array(n * maxCand);
  const counts = new Uint8Array(n);
  const bw = new BitWriter(Math.max(1024, n));
  let start = 0;
  while (start < n) {
    const end = Math.min(n, start + BLOCK_SIZE);
    const last = end === n;
    findMatches(data, start, end, head, prev, lens, dists, counts, strides, maxChain, maxCand);
    const hist = new Uint32Array(288);
    for (let i = start; i < end; i++) hist[data[i]]++;
    hist[256] = 1;
    const histLen = codeLengths(hist, 15);
    // Length symbols (257-287) never occur in a byte histogram: price them at the
    // fixed-Huffman cost (7 bits) instead of the "unused" cost, or matches would be
    // priced out of the first parse entirely.
    const initLit = costsOf(histLen);
    for (let s = 257; s < 288; s++) initLit[s] = 7;
    initLit[256] = 7;
    let toks = parseBlockDP(data, start, end, lens, dists, counts, initLit, FIXED_DIST, maxCand);
    let winToks = toks;
    let winDyn = true;
    let winLen = Infinity;
    for (let it = 0; it <= iterations; it++) {
      const { lf, df } = freqsOf(toks);
      const ll = codeLengths(lf, 15);
      const dl = codeLengths(df, 15);
      const bwDyn = new BitWriter(Math.max(1024, end - start));
      emitDynamicBlock(bwDyn, toks, last);
      const dynLen = bwDyn.bytes().length;
      const bwFix = new BitWriter(Math.max(1024, end - start));
      emitFixedBlock(bwFix, toks, last);
      const fixLen = bwFix.bytes().length;
      if (dynLen <= fixLen) {
        if (dynLen < winLen) { winLen = dynLen; winToks = toks; winDyn = true; }
      } else if (fixLen < winLen) {
        winLen = fixLen; winToks = toks; winDyn = false;
      }
      if (it < iterations) toks = parseBlockDP(data, start, end, lens, dists, counts, costsOf(ll), costsOf(dl), maxCand);
    }
    if (winDyn) emitDynamicBlock(bw, winToks, last);
    else emitFixedBlock(bw, winToks, last);
    start = end;
  }
  const def = bw.bytes();
  const out = new Uint8Array(2 + def.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(def, 2);
  new DataView(out.buffer).setUint32(2 + def.length, adler32(data));
  return out;
}

// ---------- per-image pipeline ----------
function compressImage(rgba, width, height) {
  const best = screen(rgba, width, height);
  const strides = [width * best.form.bpp + 1];
  const big = best.data.length > CHEAP_ABOVE;
  const mine = deflateOptimal(best.data, strides,
    big ? CHEAP_CHAIN : MAX_CHAIN, big ? CHEAP_CAND : MAX_CAND, big ? CHEAP_ITER : ITERATIONS);
  const plain = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  const zlib = mine.length <= plain.length ? mine : plain;
  const chunks = [['IHDR', ihdrOf(width, height, best.form.ct)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressImage(image.rgba, image.width, image.height));
}
