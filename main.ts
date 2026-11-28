// Prototype PNG squeezer (scratch; will become repo main.ts).
// Node built-ins only. Deterministic: no clock, no env-dependent choices.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- PNG decode (input is stored RGBA, but handle any filter) ----------
function decodePng(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50) throw new Error('not png');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (pos < bytes.length) {
    const len = bytes.readUInt32BE(pos);
    const type = bytes.toString('ascii', pos + 4, pos + 8);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || colorType !== 6) throw new Error(`unsupported input ${bitDepth}/${colorType}/${interlace}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    unfilter(f, row, prev, 4, out);
    prev = out;
  }
  return { rgba, width, height };
}
function unfilter(f, row, prev, bpp, out) {
  if (f === 0) { out.set(row); return; }
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let v = row[i];
    if (f === 1) v = (v + a) & 0xff;
    else if (f === 2) v = (v + b) & 0xff;
    else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
    else if (f === 4) {
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      v = (v + pr) & 0xff;
    }
    out[i] = v;
  }
}

// ---------- PNG filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    let p = 0;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else {
      const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
      p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[i] = (cur[i] - p) & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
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

// ---------- analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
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
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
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

// palette orders: count, luminance, first-appearance, rgb-lex, greedy nearest-neighbour
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  let entries;
  if (order === 'greedy') {
    // greedy nearest neighbour in RGB space starting from most frequent colour
    const rest = [...colours].sort((x, y) => y.count - x.count || x.word - y.word);
    entries = [rest.shift()];
    while (rest.length) {
      const last = entries[entries.length - 1].rgba;
      let bi = 0, bd = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const c = rest[i].rgba;
        const d = (c[0] - last[0]) ** 2 + (c[1] - last[1]) ** 2 + (c[2] - last[2]) ** 2;
        if (d < bd) { bd = d; bi = i; }
      }
      entries.push(rest.splice(bi, 1)[0]);
    }
    // transparent entries first so tRNS is short
    entries.sort((x, y) => (x.rgba[3] === 255 ? 1 : 0) - (y.rgba[3] === 255 ? 1 : 0) || (x.rgba[3] - y.rgba[3]));
  } else {
    entries = [...colours].sort((x, y) => {
      const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
      if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
      if (order === 'first') return x.word - y.word; // placeholder, replaced below
      if (order === 'rgblex') return x.rgba[0] - y.rgba[0] || x.rgba[1] - y.rgba[1] || x.rgba[2] - y.rgba[2] || x.word - y.word;
      return y.count - x.count || x.word - y.word;
    });
  }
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

// ---------- filtering strategies ----------
const BRUTE_CONTEXT = 32768;
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride + 1));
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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
  }
  return raw;
}

// ---------- PNG writing ----------
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])), 8 + data.length);
  return out;
}
function pngOf(width, height, colourType, plte, trns, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colourType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

// ---------- forms ----------
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'greedy']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, order,
        filters: [0, 'minsum'] });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, order: 'channels',
    filters: [0, 1, 2, 4, 'minsum', 'pairs'] });
  return forms;
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
// Finalists (measured on the practice set): low memLevel wins on Node's zlib
// (L9m5/L9m6 beat m8/m9 everywhere). Cut from 5 settings x top-2 to 2 x top-1:
// the full-data finals were the second-biggest time sink after brute filters.
const FINALS = [
  { level: 9, memLevel: 6, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 5, strategy: constants.Z_DEFAULT_STRATEGY },
];

function compressImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const cands = [];
  for (const form of forms) {
    const over = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    for (const choice of form.filters) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      cands.push({ form, choice, over, data, bytes: z.length + over });
    }
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  let best = null;
  for (const c of cands.slice(0, 1)) {
    for (const opts of FINALS) {
      const z = deflateSync(c.data, opts);
      const total = z.length + c.over;
      if (best === null || total < best.total) best = { form: c.form, choice: c.choice, idat: z, total };
    }
  }
  // Optimal-parse deflate on the best candidate's filtered data; keep whichever is smaller.
  // Chain depth 32 / niceLen 64 (was 128 / 258): the single heaviest pass.
  // Size-gated, not wall-clock-gated, so the run stays byte-for-byte
  // reproducible (L1 regrade): deflateOpt only runs when the filtered data
  // is at most 150 KiB; bigger images keep the zlib finals above.
  // deflateOpt returns a whole zlib stream, which is exactly what an IDAT chunk holds.
  const top = cands[0];
  if (top.data.length <= 150 * 1024) {
    const od = deflateOpt(top.data, { iterations: 1, maxChain: 32, niceLen: 64, blockSize: 262144, adaptive: false });
    const odTotal = od.length + top.over;
    if (odTotal < best.total) best = { form: top.form, choice: top.choice, idat: od, total: odTotal };
  }
  const png = pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, best.idat);
  return { png, ct: best.form.colourType, order: best.form.order, choice: best.choice, bytes: png.length };
}

const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const LEN_TOP = [3,4,5,6,7,8,9,10,12,14,16,18,22,26,30,34,42,50,58,66,82,98,114,130,162,194,226,257,258];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

function lenSym(l) { let s = 0; for (let i = 0; i < 29; i++) { if (LEN_BASE[i] <= l) s = i; else break; } return s; }
function distSym(d) { let s = 0; for (let i = 0; i < 30; i++) { if (DIST_BASE[i] <= d) s = i; else break; } return s; }

// ---------- Huffman code lengths: tree + zlib-style overflow fix ----------
// Build the unconstrained Huffman tree; if any depth exceeds maxLen, clamp and
// repair the length counts (zlib gen_bitlen), then reassign lengths by frequency.
function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Array(n).fill(0);
  const items = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) items.push(i);
  if (items.length === 0) return lengths;
  if (items.length === 1) { lengths[items[0]] = 1; return lengths; }
  let nodes = items.map((i) => ({ freq: freqs[i], sym: i, left: null, right: null }));
  const cmp = (a, b) => (a.freq - b.freq) || (a.sym - b.sym);
  while (nodes.length > 1) {
    nodes.sort(cmp);
    const a = nodes.shift(), b = nodes.shift();
    nodes.push({ freq: a.freq + b.freq, sym: -1, left: a, right: b });
  }
  (function walk(nd, d) {
    if (nd.sym >= 0) { lengths[nd.sym] = d; return; }
    walk(nd.left, d + 1); walk(nd.right, d + 1);
  })(nodes[0], 0);
  let maxD = 0;
  for (const l of lengths) if (l > maxD) maxD = l;
  if (maxD <= maxLen) return lengths;
  // Clamp + overflow repair on the length counts (zlib gen_bitlen's move,
  // driven by the Kraft sum in units of 2^-maxLen so it stops exactly at 1).
  const blCount = new Array(maxLen + 1).fill(0);
  for (let i = 0; i < n; i++) {
    if (lengths[i] > 0) blCount[Math.min(lengths[i], maxLen)]++;
  }
  const target = 1 << maxLen;
  let units = 0;
  for (let l = 1; l <= maxLen; l++) units += blCount[l] * (1 << (maxLen - l));
  let guard = 0;
  while (units > target && guard++ < 10000) {
    let bits = maxLen - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (blCount[bits] === 0 || blCount[maxLen] === 0) break; // cannot repair
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxLen]--;
    units -= 1;
  }
  // Reassign: shortest lengths to most frequent symbols.
  const byFreq = items.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
  let k = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let j = 0; j < blCount[len] && k < byFreq.length; j++) lengths[byFreq[k++]] = len;
  }
  for (let i = 0; i < n; i++) if (freqs[i] === 0) lengths[i] = 0;
  return lengths;
}

function codesFromLengths(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + (blCount[b - 1] || 0)) << 1; nextCode[b] = code; }
  const codes = new Array(lengths.length).fill(0);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return { codes, maxLen };
}

// ---------- bit writer (Huffman codes emitted MSB-first) ----------
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(value, len) {
    this.acc |= (value & ((len === 32 ? 0xffffffff : (1 << len) - 1))) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeCode(code, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | ((code >> i) & 1);
    this.writeBits(v, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Buffer.from(this.bytes);
  }
}

function adler32(buf) {
  let a = 1, b = 0;
  const MOD = 65521;
  for (let i = 0; i < buf.length; i++) { a = (a + buf[i]) % MOD; b = (b + a) % MOD; }
  return ((b << 16) | a) >>> 0;
}

// ---------- matcher: hash chains ----------
const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
function hash3(d, i) {
  // Fibonacci hash on the 3 bytes, exact 32-bit arithmetic via Math.imul.
  const v = (d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2];
  return (Math.imul(v, 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}
class Matcher {
  constructor(data, adaptive = true) {
    this.d = data; this.n = data.length;
    this.u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length);
    this.adaptive = adaptive;
  }
  insert(i) { const h = hash3(this.d, i); this.prev[i] = this.head[h]; this.head[h] = i; }
  // longest match at position i (chains only contain positions < i).
  // Returns len | (dist << 10) packed into one number (no allocation).
  longest(i, maxChain, niceLen) {
    const d = this.d, n = this.n;
    if (i + 3 > n) return 0;
    let cand = this.head[hash3(d, i)];
    let bestLen = 0, bestDist = 0;
    let midLen = 0, midDist = 0;   // longest match with dist < 1024
    let nearLen = 0, nearDist = 0; // longest match with dist < 128
    const limit = i > 32768 ? i - 32768 : 0;
    let chain = 0;
    let chainLimit = maxChain;
    const u32 = this.u32;
    const maxL = Math.min(258, n - i);
    while (cand >= limit && chain < chainLimit) {
      chain++;
      const dd = i - cand;
      // A candidate is worth extending if it can beat ANY class best:
      // overall longest, longest dist<1024, or longest dist<128.
      const needOverall = d[cand + bestLen] === d[i + bestLen];
      const needMid = dd < 1024 && d[cand + midLen] === d[i + midLen];
      const needNear = dd < 128 && d[cand + nearLen] === d[i + nearLen];
      if (needOverall || needMid || needNear) {
        // Extend from 0 (bytes [0,bestLen) are NOT yet verified for this candidate).
        let l = 0;
        if (((i - cand) & 3) === 0) {
          while (l < maxL && ((cand + l) & 3) !== 0 && d[cand + l] === d[i + l]) l++;
          while (l + 4 <= maxL && u32[(cand + l) >>> 2] === u32[(i + l) >>> 2]) l += 4;
        }
        while (l < maxL && d[cand + l] === d[i + l]) l++;
        if (l > bestLen) {
          bestLen = l; bestDist = dd;
          if (l >= niceLen) break;
          if (this.adaptive && l >= 32 && chainLimit > 8) chainLimit = Math.max(8, chainLimit >> 2);
        }
        if (dd < 1024 && l > midLen) { midLen = l; midDist = dd; }
        if (dd < 128 && l > nearLen) { nearLen = l; nearDist = dd; }
      }
      cand = this.prev[cand];
    }
    this.c0 = bestLen | (bestDist << 10);
    this.c1 = midLen | (midDist << 10);
    this.c2 = nearLen | (nearDist << 10);
    return this.c0;
  }
}

// ---------- greedy tokenize (initial frequencies) ----------
function greedyFreqs(data, maxChain, niceLen, adaptive = true) {
  const n = data.length;
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(30).fill(0);
  const m = new Matcher(data, adaptive);
  let i = 0;
  while (i < n) {
    let len = 0, dist = 0;
    if (i + 3 <= n) { const p = m.longest(i, maxChain, niceLen); len = p & 1023; dist = p >>> 10; }
    if (len >= 3) {
      let len2 = 0;
      if (i + 1 + 3 <= n) len2 = m.longest(i + 1, maxChain, niceLen) & 1023;
      if (len2 > len) { litFreq[data[i]]++; m.insert(i); i++; continue; }
      litFreq[257 + lenSym(len)]++;
      distFreq[distSym(dist)]++;
      for (let k = 0; k < len; k++) if (i + k + 3 <= n) m.insert(i + k);
      i += len;
    } else { litFreq[data[i]]++; m.insert(i); i++; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// ---------- DP optimal parse ----------
function dpParse(data, litLen, distLen, maxChain, niceLen, adaptive = true, allLengths = false) {
  const n = data.length;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) { const s = lenSym(l); lenCost[l] = (litLen[257 + s] || 0) + LEN_EXTRA[s]; }
  const distCost = new Float64Array(32769);
  for (let dd = 1; dd <= 32768; dd++) { const s = distSym(dd); distCost[dd] = (distLen[s] || 0) + DIST_EXTRA[s]; }
  const dp = new Float64Array(n + 1).fill(Infinity);
  // choice recorded per TARGET position j: the token ending at j that achieves dp[j]
  const bestLen = new Int16Array(n + 1); // 0 = literal, else match length
  const bestDist = new Int32Array(n + 1);
  dp[0] = 0;
  const m = new Matcher(data, adaptive);
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) { m.insert(i); continue; }
    const lc = base + (litLen[data[i]] || 0);
    if (lc < dp[i + 1]) { dp[i + 1] = lc; bestLen[i + 1] = 0; bestDist[i + 1] = 0; }
    if (i + 3 <= n) {
      const packed = m.longest(i, maxChain, niceLen);
      const L = packed & 1023, D = packed >>> 10;
      if (L >= 3) {
        const dc = distCost[D];
        // candidate lengths: 3..min(L,10), plateau tops, L (sorted, deduped)
        let prevL = -1;
        const consider = (l) => {
          if (l === prevL) return;
          prevL = l;
          const c = base + lenCost[l] + dc;
          if (c < dp[i + l]) { dp[i + l] = c; bestLen[i + l] = l; bestDist[i + l] = D; }
        };
        for (let l = 3; l <= Math.min(L, 10); l++) consider(l);
        for (let t = 0; t < LEN_TOP.length; t++) { const l = LEN_TOP[t]; if (l > 10 && l <= L) consider(l); }
        consider(L);
      }
    }
    m.insert(i);
  }
  // backtrack from n using per-target choices
  const tokens = [];
  const offsets = [];
  let j = n;
  while (j > 0) {
    const l = bestLen[j];
    if (l === 0) { tokens.push(data[j - 1]); offsets.push(j - 1); j--; }
    else { tokens.push([l, bestDist[j]]); offsets.push(j - l); j -= l; }
  }
  tokens.reverse();
  offsets.reverse();
  return { tokens, offsets, cost: dp[n] };
}

function tokenFreqs(tokens) {
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(30).fill(0);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else { litFreq[257 + lenSym(t[0])]++; distFreq[distSym(t[1])]++; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// ---------- encode one dynamic-Huffman block ----------
// tokens: numbers (literals) or [len, dist]. raw: the block's input bytes
// (used only if the Huffman tables turn out invalid -> stored blocks).
function encodeBlock(bw, tokens, raw, isFinal) {
  let { litFreq, distFreq } = tokenFreqs(tokens);
  // A Huffman table needs at least 2 used symbols to form a complete prefix
  // code (Kraft == 1). Force a second symbol when only one is used:
  // - no matches at all -> dist table is empty (force 2 dist symbols);
  // - all matches share one distance code -> dist table is degenerate (force 1 more).
  // Same defensively for the lit table (e.g. a block of a single repeated literal).
  const ensureTwo = (freq) => {
    let used = -1, count = 0;
    for (let s = 0; s < freq.length; s++) if (freq[s] > 0) { used = s; count++; }
    if (count === 0) { freq[0]++; freq[1]++; }
    else if (count === 1) {
      for (let s = 0; s < freq.length; s++) if (s !== used) { freq[s]++; break; }
    }
  };
  ensureTwo(litFreq);
  ensureTwo(distFreq);
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  // Validate: complete prefix codes (Kraft == 1), else fall back to stored blocks.
  const kraft = (lens) => {
    let s = 0;
    for (const l of lens) if (l > 0) s += 1 / (1 << l);
    return s;
  };
  const litKraft = kraft(litLen), distKraft = kraft(distLen);
  const litUsed = litLen.some((l) => l > 0), distUsed = distLen.some((l) => l > 0);
  if (!litUsed || !distUsed || Math.abs(litKraft - 1) > 1e-9 || Math.abs(distKraft - 1) > 1e-9) {
    // Stored blocks (BTYPE=00), each at most 65535 bytes.
    let off = 0;
    while (off < raw.length || raw.length === 0) {
      const take = Math.min(65535, raw.length - off);
      const last = off + take >= raw.length;
      bw.writeBits(last && isFinal ? 1 : 0, 1); // BFINAL (only the very last stored chunk ends the stream)
      bw.writeBits(0, 2); // BTYPE=00 stored
      // align to byte boundary: flush partial byte (acc holds <8 bits, all zero padding)
      if (bw.nbits > 0) { bw.bytes.push(bw.acc & 0xff); bw.acc = 0; bw.nbits = 0; }
      const len = take;
      bw.bytes.push(len & 0xff, (len >> 8) & 0xff, (~len) & 0xff, ((~len) >> 8) & 0xff);
      for (let i = 0; i < take; i++) bw.bytes.push(raw[off + i]);
      off += take;
      if (raw.length === 0) break;
    }
    return;
  }
  const { codes: litCodes } = codesFromLengths(litLen);
  const { codes: distCodes } = codesFromLengths(distLen);
  let nlit = 257, ndist = 1;
  for (let s = 285; s >= 257; s--) if (litLen[s] > 0) { nlit = s + 1; break; }
  for (let s = 29; s >= 0; s--) if (distLen[s] > 0) { ndist = s + 1; break; }
  const allLens = litLen.slice(0, nlit).concat(distLen.slice(0, ndist));
  // RLE-encode the code lengths with symbols 0-18.
  const syms = [];
  {
    let idx = 0;
    while (idx < allLens.length) {
      const v = allLens[idx];
      let run = 1;
      while (idx + run < allLens.length && allLens[idx + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const take = Math.min(r, 138); syms.push([18, take]); r -= take; }
        if (r >= 3) { syms.push([17, r]); r = 0; }
        while (r > 0) { syms.push([0, 0]); r--; }
      } else {
        syms.push([v, 0]);
        let r = run - 1;
        while (r >= 3) { const take = Math.min(r, 6); syms.push([16, take]); r -= take; }
        while (r > 0) { syms.push([v, 0]); r--; }
      }
      idx += run;
    }
  }
  const clFreq = new Array(19).fill(0);
  for (const [s] of syms) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const { codes: clCodes } = codesFromLengths(clLen);
  let ncl = 4;
  for (let k = 18; k >= 4; k--) if (clLen[CL_ORDER[k]] > 0) { ncl = k + 1; break; }
  // header
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(nlit - 257, 5);
  bw.writeBits(ndist - 1, 5);
  bw.writeBits(ncl - 4, 4);
  for (let k = 0; k < ncl; k++) bw.writeBits(clLen[CL_ORDER[k]], 3);
  // code lengths
  let prev = -1;
  for (const [s, extra] of syms) {
    bw.writeCode(clCodes[s], clLen[s]);
    if (s === 16) bw.writeBits(extra - 3, 2);
    else if (s === 17) bw.writeBits(extra - 3, 3);
    else if (s === 18) bw.writeBits(extra - 11, 7);
    if (s >= 0 && s <= 15) prev = s;
  }
  // data
  for (const t of tokens) {
    if (typeof t === 'number') {
      bw.writeCode(litCodes[t], litLen[t]);
    } else {
      const [len, dist] = t;
      const ls = lenSym(len);
      bw.writeCode(litCodes[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls] > 0) bw.writeBits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSym(dist);
      bw.writeCode(distCodes[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) bw.writeBits(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litCodes[256], litLen[256]);
}

// ---------- top-level: optimal deflate -> zlib stream ----------
function deflateOpt(data, opts = {}) {
  const iterations = opts.iterations ?? 2;
  const maxChain = opts.maxChain ?? 64;
  const niceLen = opts.niceLen ?? 64;
  const blockSize = opts.blockSize ?? 131072;
  const adaptive = opts.adaptive ?? true;
  const allLengths = opts.allLengths ?? false;
  const initModel = opts.initModel ?? 'greedy';
  const greedyChain = opts.greedyChain ?? maxChain;
  let litLen, distLen;
  if (initModel === 'fixed') {
    // DEFLATE fixed Huffman lengths: no greedy pass needed (saves a full matcher pass).
    litLen = new Array(288).fill(0);
    for (let s = 0; s <= 143; s++) litLen[s] = 8;
    for (let s = 144; s <= 255; s++) litLen[s] = 9;
    for (let s = 256; s <= 279; s++) litLen[s] = 7;
    for (let s = 280; s <= 287; s++) litLen[s] = 8;
    distLen = new Array(30).fill(5);
  } else {
    const { litFreq, distFreq } = greedyFreqs(data, greedyChain, niceLen, adaptive);
    litLen = huffmanLengths(litFreq, 15);
    distLen = huffmanLengths(distFreq, 15);
  }
  let parsed = null;
  for (let it = 0; it < iterations; it++) {
    parsed = dpParse(data, litLen, distLen, maxChain, niceLen, adaptive, allLengths);
    const f = tokenFreqs(parsed.tokens);
    litLen = huffmanLengths(f.litFreq, 15);
    distLen = huffmanLengths(f.distFreq, 15);
  }
  // split tokens into blocks by input offset
  const { tokens, offsets } = parsed;
  const blocks = [];
  let cur = [], curStart = 0, curEnd = 0;
  const tokLen = (t) => (typeof t === 'number' ? 1 : t[0]);
  for (let k = 0; k < tokens.length; k++) {
    if (cur.length > 0 && offsets[k] - curStart >= blockSize) {
      blocks.push({ tokens: cur, raw: data.subarray(curStart, curEnd) });
      cur = []; curStart = offsets[k];
    }
    cur.push(tokens[k]);
    curEnd = offsets[k] + tokLen(tokens[k]);
  }
  if (cur.length > 0) blocks.push({ tokens: cur, raw: data.subarray(curStart, curEnd) });
  const bw = new BitWriter();
  bw.writeBits(0x78, 8); // zlib header CMF (deflate, 32K window)
  bw.writeBits(0x9c, 8); // FLG (default compression, check bits ok: 0x789c % 31 == 0)
  for (let b = 0; b < blocks.length; b++) encodeBlock(bw, blocks[b].tokens, blocks[b].raw, b === blocks.length - 1);
  const deflated = bw.finish();
  const ad = adler32(data);
  const out = Buffer.alloc(deflated.length + 4);
  deflated.copy(out, 0);
  out.writeUInt32BE(ad, deflated.length);
  return out;
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(I).sort();
const t0 = Date.now();
for (const id of ids) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const r = compressImage(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), r.png);
  console.log(id, 'ct', r.ct, 'order', r.order, 'filter', r.choice, 'bytes', r.bytes, ((Date.now() - t0) / 1000).toFixed(1) + 's');
}
console.log('total', ((Date.now() - t0) / 1000).toFixed(1) + 's');

