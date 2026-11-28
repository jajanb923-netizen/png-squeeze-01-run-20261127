// png-squeeze-01 entry: lossless PNG re-encoder that squeezes 1280x720 RGBA
// screenshots as small as it can. Own implementation, stdlib Node only.
//
// Pipeline per instance:
//   1. Decode the stored input PNG (inflate + unfilter, any colour type).
//   2. Analyse the pixels: opaque? grey? at most 256 distinct colours?
//      a single transparent value that a tRNS key can stand for?
//   3. Try the lossless forms that can hold the image exactly:
//      palette (count order / luminance order) when <= 256 colours,
//      grey / grey+alpha / RGB / RGBA (+ tRNS key) otherwise.
//   4. For each form, choose filters per row by minimum-sum and by
//      brute-force deflate cost, screen each candidate with zlib, and keep
//      the smallest file. The winner is written with zlib level 9.
// Deterministic: no clock, no randomness, fixed iteration order.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Filter one row of `cur` (stride bytes, bpp bytes per pixel) against `prev`
// (the row above, or null) with filter `type` into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredictor(a, b, c);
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

// Decode a PNG file into { width, height, rgba }. Accepts colour types
// 0, 2, 3, 4, 6 at bit depth 8, non-interlaced.
function decodePng(bytes) {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0 || !(header.colourType in CHANNELS)) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!ended || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis

// What the image holds: opaque? grey? its colours when at most 256.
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
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel, or null.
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------- forms

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  // Greedy nearest-neighbour order through colour space: colours that look
  // alike sit next to each other in the palette, so neighbouring pixels of
  // similar colours get neighbouring indices and the filters emit small
  // differences. Transparent entries always come first (short tRNS).
  const greedy = (list) => {
    const rest = [...list];
    const out = [];
    let cur = rest.splice(rest.reduce((bi, c, i) => (c.count > rest[bi].count ? i : bi), 0), 1)[0];
    out.push(cur);
    while (rest.length) {
      let bi = 0, bd = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const c = rest[i];
        const d = (c.rgba[0] - cur.rgba[0]) ** 2 + (c.rgba[1] - cur.rgba[1]) ** 2 + (c.rgba[2] - cur.rgba[2]) ** 2;
        if (d < bd) { bd = d; bi = i; }
      }
      cur = rest.splice(bi, 1)[0];
      out.push(cur);
    }
    return out;
  };
  let entries;
  if (order === 'greedy') {
    const transparent = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || y.count - x.count);
    const opaque = colours.filter((c) => c.rgba[3] === 255);
    entries = [...transparent, ...greedy(opaque)];
  } else {
    entries = [...colours].sort((x, y) => {
      const ta = x.rgba[3] === 255 ? 1 : 0;
      const tb = y.rgba[3] === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
      if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
      return y.count - x.count || x.word - y.word;
    });
  }
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    forms.push(paletteForm(rgba, colours, 'greedy'));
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering

// Filter `samples` (height rows of width*bpp) once, accumulating every
// candidate stream in a single pass over the rows:
//   fixed 0..4 (one filter for every row),
//   'minsum' (per row, the filter whose bytes have the least signed sum),
//   'pairs'  (per row, the filter whose bytes hold the fewest distinct
//             neighbouring byte pairs),
//   'brute'  (per row, the filter whose row deflates smallest, with the
//             32 KiB written before it as dictionary).
// A fixed filter can beat the per-row adaptive ones: unfiltered rows keep
// long runs of equal bytes that LZ77 matches across rows, while a
// per-row choice can break those runs (the alpha screenshots especially).
// Returns [{ name, data }], one stream per candidate.
function filterCandidates(samples, width, height, bpp) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const names = ['fixed0', 'fixed1', 'fixed2', 'fixed3', 'fixed4', 'minsum', 'pairs', 'brute'];
  const streams = names.map(() => new Uint8Array(height * rowLen));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(rowLen));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const pairsOf = (row) => {
    let n = 0;
    stamp++;
    for (let i = 1; i < row.length; i++) {
      const pair = (row[i - 1] << 8) | row[i];
      if (seen[pair] !== stamp) {
        seen[pair] = stamp;
        n++;
      }
    }
    return n;
  };
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      streams[t].set(trial[t], at);
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      const s = signedSum(trial[t].subarray(1));
      if (s < best) {
        best = s;
        type = t;
      }
    }
    streams[5].set(trial[type], at);
    type = 0;
    best = Infinity;
    for (let t = 0; t < 5; t++) {
      const s = pairsOf(trial[t].subarray(1));
      if (s < best) {
        best = s;
        type = t;
      }
    }
    streams[6].set(trial[type], at);
    const before = streams[7].subarray(Math.max(0, at - 32768), at);
    type = 0;
    best = Infinity;
    for (let t = 0; t < 5; t++) {
      const cost = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    streams[7].set(trial[type], at);
  }
  return names.map((name, i) => ({ name, data: streams[i] }));
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------- own deflate
// A DEFLATE compressor of my own (lazy-match LZ77 with hash chains, then
// dynamic-Huffman blocks), written so its stream can beat zlib level 9 on
// these filtered screenshots: zlib's lazy matcher stops its chain search
// early once a good match is found, which misses longer matches further
// down the chain on the very repetitive rows of a screenshot. The stream is
// only kept when it is smaller than zlib's for the same data, so it can
// never hurt. Fully deterministic: fixed chain limits, no clock.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

// Length-limited Huffman code lengths from symbol frequencies: build the
// unlimited Huffman tree, clamp to maxBits, then repair the Kraft sum to
// exactly 2^maxBits (lengthen the least-frequent movable leaf while
// oversubscribed, shorten the longest leaf while undersubscribed).
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) push({ f: freq[s], sym: s });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ f: a.f + b.f, left: a, right: b });
  }
  const walk = (node, depth) => {
    if (node.sym !== undefined) { lens[node.sym] = depth; return; }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(pop(), 0);
  for (let i = 0; i < n; i++) if (lens[i] > maxBits) lens[i] = maxBits;
  const target = 1 << maxBits;
  const kraft = () => {
    let s = 0;
    for (let i = 0; i < n; i++) if (lens[i]) s += 1 << (maxBits - lens[i]);
    return s;
  };
  let guard = 0;
  while (kraft() > target && guard++ < 100000) {
    let pick = -1;
    for (let i = 0; i < n; i++) {
      if (lens[i] && lens[i] < maxBits && (pick < 0 || freq[i] < freq[pick])) pick = i;
    }
    if (pick < 0) break;
    lens[pick]++;
  }
  guard = 0;
  while (kraft() < target && guard++ < 100000) {
    let pick = -1, longest = -1;
    for (let i = 0; i < n; i++) if (lens[i] > longest) { longest = lens[i]; pick = i; }
    if (pick < 0 || longest <= 1) break;
    lens[pick]--;
  }
  return lens;
}

function huffCodes(lens) {
  let maxBits = 1;
  for (let i = 0; i < lens.length; i++) if (lens[i] > maxBits) maxBits = lens[i];
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lens.length; i++) if (lens[i]) blCount[lens[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(lens.length);
  for (let i = 0; i < lens.length; i++) if (lens[i]) codes[i] = nextCode[lens[i]]++;
  return codes;
}

// Lazy-match LZ77 parse of `data`. Costs are the fixed-Huffman bit costs:
// literal by symbol, length and distance codes by their fixed lengths.
// Returns parallel arrays: literal byte (0 for a match), match length (0
// for a literal), match distance.
function lzParse(data, maxChain) {
  const n = data.length;
  const litCost = new Float64Array(286);
  for (let s = 0; s < 286; s++) litCost[s] = s <= 143 ? 8 : s <= 255 ? 9 : s <= 279 ? 7 : 8;
  const lenCost = new Float64Array(29);
  for (let c = 0; c < 29; c++) lenCost[c] = (257 + c) <= 279 ? 7 : 8;
  const distCost = new Float64Array(30).fill(5);
  const HASH_MASK = (1 << 15) - 1;
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const h3 = (i) => (Math.imul(((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]), 2654435761) >>> 17) & HASH_MASK;
  const toksLit = [], toksLen = [], toksDist = [];
  const insert = (i) => {
    if (i + 2 < n) {
      const h = h3(i);
      prev[i] = head[h];
      head[h] = i;
    }
  };
  const matchCost = (len, dist) => {
    const lc = lenCode(len), dc = distCode(dist);
    return lenCost[lc] + LEN_EXTRA[lc] + distCost[dc] + DIST_EXTRA[dc];
  };
  const findMatch = (i, limit) => {
    let bestLen = 0, bestDist = 0;
    if (i + 2 >= n) return { len: 0, dist: 0 };
    const h = h3(i);
    let cand = head[h];
    let chain = 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && chain < limit) {
      const dist = i - cand;
      if (dist > 32768) break;
      // Quick reject: only a candidate whose byte at bestLen matches can
      // beat the best length found so far.
      if (bestLen >= 3) {
        if (data[cand + bestLen] !== data[i + bestLen] || data[cand] !== data[i] || data[cand + 1] !== data[i + 1]) {
          cand = prev[cand];
          chain++;
          continue;
        }
      }
      let len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= 258) break;
      }
      cand = prev[cand];
      chain++;
    }
    return { len: bestLen, dist: bestDist };
  };
  let i = 0;
  while (i < n) {
    const m = findMatch(i, maxChain);
    insert(i);
    let useLen = 0, useDist = 0;
    if (m.len >= 3) {
      const m2 = findMatch(i + 1, maxChain);
      if (m2.len > m.len || (m2.len === m.len && m2.len >= 3 && matchCost(m2.len, m2.dist) < matchCost(m.len, m.dist))) {
        toksLit.push(data[i]); toksLen.push(0); toksDist.push(0);
        i++;
        continue;
      }
      useLen = m.len;
      useDist = m.dist;
    }
    if (useLen >= 3) {
      toksLit.push(0); toksLen.push(useLen); toksDist.push(useDist);
      for (let k = 1; k < useLen; k++) insert(i + k);
      i += useLen;
    } else {
      toksLit.push(data[i]); toksLen.push(0); toksDist.push(0);
      i++;
    }
  }
  return { toksLit, toksLen, toksDist };
}

function symbolFreqs(toks, from, to) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  const { toksLit, toksLen, toksDist } = toks;
  for (let k = from; k < to; k++) {
    if (toksLen[k] === 0) litFreq[toksLit[k]]++;
    else {
      litFreq[257 + lenCode(toksLen[k])]++;
      distFreq[distCode(toksDist[k])]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

class BitWriter {
  constructor() { this.out = []; this.bitBuf = 0; this.bitCnt = 0; }
  putBits(val, n) {
    this.bitBuf |= (val & ((1 << n) - 1)) << this.bitCnt;
    this.bitCnt += n;
    while (this.bitCnt >= 8) { this.out.push(this.bitBuf & 0xff); this.bitBuf >>>= 8; this.bitCnt -= 8; }
  }
  putCode(code, len) {
    let rev = 0;
    for (let b = 0; b < len; b++) rev = (rev << 1) | ((code >>> b) & 1);
    this.putBits(rev, len);
  }
  finish() {
    if (this.bitCnt > 0) this.out.push(this.bitBuf & 0xff);
    return new Uint8Array(this.out);
  }
}

// One token range as a dynamic-Huffman deflate block (BFINAL when last).
function encodeBlock(toks, from, to, last, w) {
  const { litFreq, distFreq } = symbolFreqs(toks, from, to);
  if (distFreq.every((v) => v === 0)) { distFreq[0] = 1; distFreq[1] = 1; }
  const litLens = huffLengths(litFreq, 15);
  const distLens = huffLengths(distFreq, 15);
  const litCodes = huffCodes(litLens);
  const distCodes = huffCodes(distLens);
  let litCount = 286;
  while (litCount > 257 && litLens[litCount - 1] === 0) litCount--;
  let distCount = 30;
  while (distCount > 1 && distLens[distCount - 1] === 0) distCount--;
  const seq = [];
  for (let i = 0; i < litCount; i++) seq.push(litLens[i]);
  for (let i = 0; i < distCount; i++) seq.push(distLens[i]);
  const clPairs = [];
  const clFreq = new Int32Array(19);
  let p = 0;
  while (p < seq.length) {
    const v = seq[p];
    let run = 1;
    while (p + run < seq.length && seq[p + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        clPairs.push([18, take - 11]);
        clFreq[18]++;
        left -= take;
      }
      if (left >= 3) { clPairs.push([17, left - 3]); clFreq[17]++; left = 0; }
      while (left > 0) { clPairs.push([0, 0]); clFreq[0]++; left--; }
    } else {
      clPairs.push([v, 0]);
      clFreq[v]++;
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        clPairs.push([16, take - 3]);
        clFreq[16]++;
        left -= take;
      }
      while (left > 0) { clPairs.push([v, 0]); clFreq[v]++; left--; }
    }
    p += run;
  }
  const clLens = huffLengths(clFreq, 7);
  const clCodes = huffCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.putBits(last ? 1 : 0, 1);
  w.putBits(2, 2);
  w.putBits(litCount - 257, 5);
  w.putBits(distCount - 1, 5);
  w.putBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.putBits(clLens[CL_ORDER[k]], 3);
  for (const [s, extra] of clPairs) {
    w.putCode(clCodes[s], clLens[s]);
    if (s === 16) w.putBits(extra, 2);
    else if (s === 17) w.putBits(extra, 3);
    else if (s === 18) w.putBits(extra, 7);
  }
  const { toksLit, toksLen, toksDist } = toks;
  for (let k = from; k < to; k++) {
    if (toksLen[k] === 0) {
      w.putCode(litCodes[toksLit[k]], litLens[toksLit[k]]);
    } else {
      const lc = lenCode(toksLen[k]);
      w.putCode(litCodes[257 + lc], litLens[257 + lc]);
      if (LEN_EXTRA[lc]) w.putBits(toksLen[k] - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(toksDist[k]);
      w.putCode(distCodes[dc], distLens[dc]);
      if (DIST_EXTRA[dc]) w.putBits(toksDist[k] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.putCode(litCodes[256], litLens[256]);
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// My deflate of `data`: lazy-match parse, then dynamic-Huffman blocks of
// about 150 KiB of input each (statistics change across a screenshot, so
// per-block tables beat one table for the whole file).
function myDeflate(data) {
  const toks = lzParse(data, 4096);
  const w = new BitWriter();
  let from = 0, covered = 0;
  const ntok = toks.toksLit.length;
  for (let k = 0; k < ntok; k++) {
    covered += toks.toksLen[k] === 0 ? 1 : toks.toksLen[k];
    if (covered >= 150000 && k + 1 < ntok) {
      encodeBlock(toks, from, k + 1, false, w);
      from = k + 1;
      covered = 0;
    }
  }
  encodeBlock(toks, from, ntok, true, w);
  const body = w.finish();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(data));
  return out;
}

// ---------------------------------------------------------------- encoding

// Encode one image: screen every form and every filter candidate with zlib
// level 6, then compress the best three candidates with zlib level 9 and
// the best two with my own deflate, and keep the smallest file. Level 9 is
// not always smaller than level 6 on filtered data, so both are weighed.
function encode(rgba, width, height) {
  let best = null;
  const ranked = [];
  for (const form of formsOf(rgba)) {
    for (const { name, data } of filterCandidates(form.samples, width, height, form.bpp)) {
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      ranked.push({ form, name, data, zlib, bytes: zlib.length + chunkBytes(form) });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  // Drop the losing candidates' filtered data: the run is capped at 512 MB
  // and the deflate parse allocates its own large tables.
  for (let i = 3; i < ranked.length; i++) ranked[i].data = null;
  const consider = (form, name, data, zlib) => {
    const bytes = zlib.length + chunkBytes(form);
    if (best === null || bytes < best.bytes) best = { form, name, bytes, zlib };
  };
  for (const cand of ranked.slice(0, 3)) {
    consider(cand.form, cand.name, cand.data, cand.zlib);
    consider(cand.form, cand.name, cand.data, deflateSync(cand.data, { level: 9, memLevel: 9 }));
  }
  for (const cand of ranked.slice(0, 1)) {
    consider(cand.form, cand.name, cand.data, myDeflate(cand.data));
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main

for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
