// png-squeeze-01-run-20261127 — entry main.ts (Node 22, plain JS, no deps)
// Colour-type reduction (palette / grey / grey+alpha / RGB / RGBA) + filter
// search + DP optimal-parsing DEFLATE (zopfli-style) vs zlib level 9;
// smallest per instance wins. Deterministic: fixed work knobs, no clock.

import { readdirSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- basic helpers ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function inflateStored(z) {
  let off = 2;
  const parts = [];
  let total = 0;
  for (;;) {
    const bfinal = z[off] & 1;
    const btype = (z[off] >> 1) & 3;
    if (btype !== 0) throw new Error('unexpected block type ' + btype);
    const len = z[off + 1] | (z[off + 2] << 8);
    const nlen = z[off + 3] | (z[off + 4] << 8);
    if ((len ^ 0xffff) !== nlen) throw new Error('stored len mismatch');
    parts.push(z.subarray(off + 5, off + 5 + len));
    total += len;
    off += 5 + len;
    if (bfinal) break;
  }
  return Buffer.concat(parts, total);
}
function readStoredPng(path) {
  const buf = readFileSync(path);
  let off = 8, w = 0, h = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IHDR') { w = buf.readUInt32BE(off + 8); h = buf.readUInt32BE(off + 12); }
    else if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const stored = inflateStored(Buffer.concat(idat));
  const stride = 1 + 4 * w;
  const rgba = Buffer.alloc(4 * w * h);
  for (let y = 0; y < h; y++) {
    if (stored[y * stride] !== 0) throw new Error('input row filtered');
    stored.copy(rgba, y * 4 * w, y * stride + 1, y * stride + 1 + 4 * w);
  }
  return { w, h, rgba };
}

// ---------- filters ----------
function applyFilter(samples, nRows, rowBytes, bpp, ftype) {
  const out = Buffer.alloc((rowBytes + 1) * nRows);
  for (let y = 0; y < nRows; y++) {
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    out[y * (rowBytes + 1)] = ftype;
    applyFilterRow(cur, prev, rowBytes, bpp, ftype).copy(out, y * (rowBytes + 1) + 1);
  }
  return out;
}
function heuristicFilter(samples, nRows, rowBytes, bpp) {
  const out = Buffer.alloc((rowBytes + 1) * nRows);
  for (let y = 0; y < nRows; y++) {
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    let best = 0, bestSum = Infinity;
    for (let t = 0; t < 5; t++) {
      const row = applyFilterRow(cur, prev, rowBytes, bpp, t);
      let s2 = 0;
      for (let x = 0; x < rowBytes; x++) { const v = row[x]; s2 += v < 128 ? v : 256 - v; }
      if (s2 < bestSum) { bestSum = s2; best = t; }
    }
    out[y * (rowBytes + 1)] = best;
    applyFilterRow(cur, prev, rowBytes, bpp, best).copy(out, y * (rowBytes + 1) + 1);
  }
  return out;
}
function stripFilterBytes(filtered, nRows, rowBytes) {
  const out = Buffer.allocUnsafe(nRows * rowBytes);
  for (let y = 0; y < nRows; y++)
    filtered.copy(out, y * rowBytes, y * (rowBytes + 1) + 1, y * (rowBytes + 1) + 1 + rowBytes);
  return out;
}

/** Per-strip brute-force filter choice (5 trials, zlib L4 with 32 KiB dictionary context). */
function bruteFilter(samples, nRows, rowBytes, bpp, strip) {
  const out = Buffer.alloc(nRows * (rowBytes + 1));
  const tbufs = [];
  for (let t = 0; t < 5; t++) tbufs.push(Buffer.alloc(strip * (rowBytes + 1)));
  for (let y0 = 0; y0 < nRows; y0 += strip) {
    const y1 = Math.min(nRows, y0 + strip);
    const rows = y1 - y0;
    const trials = [];
    for (let t = 0; t < 5; t++) {
      const buf = tbufs[t];
      for (let k = 0; k < rows; k++) {
        const y = y0 + k;
        const src = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
        const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
        const one = applyFilterRow(src, prev, rowBytes, bpp, t);
        const at = k * (rowBytes + 1);
        buf[at] = t;
        one.copy(buf, at + 1);
      }
      const ctxAt = Math.max(0, y0 * (rowBytes + 1) - 32768);
      const before = out.subarray(ctxAt, y0 * (rowBytes + 1));
      const opts = before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before };
      trials[t] = { buf, z: deflateSync(buf.subarray(0, rows * (rowBytes + 1)), opts).length };
    }
    let best = 0;
    for (let t = 1; t < 5; t++) if (trials[t].z < trials[best].z) best = t;
    trials[best].buf.copy(out, y0 * (rowBytes + 1), 0, rows * (rowBytes + 1));
  }
  return out;
}

/** Filter one row of samples against prev row; returns Buffer of rowBytes filtered bytes. */
function applyFilterRow(cur, prev, rowBytes, bpp, ftype) {
  const out = Buffer.alloc(rowBytes);
  for (let x = 0; x < rowBytes; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v;
    if (ftype === 0) v = cur[x];
    else if (ftype === 1) v = (cur[x] - a) & 0xff;
    else if (ftype === 2) v = (cur[x] - b) & 0xff;
    else if (ftype === 3) v = (cur[x] - ((a + b) >> 1)) & 0xff;
    else {
      const pp = a + b - c;
      const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
      const pred = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      v = (cur[x] - pred) & 0xff;
    }
    out[x] = v;
  }
  return out;
}
// ---------- DEFLATE constants ----------
const LEN_BASE = new Int32Array([3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258]);
const LEN_EXTRA = new Int32Array([0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0]);
const DIST_BASE = new Int32Array([1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577]);
const DIST_EXTRA = new Int32Array([0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13]);
const CLC_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function lenCode(l) {
  let lo = 0, hi = 28;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (LEN_BASE[m] <= l) lo = m; else hi = m - 1; }
  return lo;
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (DIST_BASE[m] <= d) lo = m; else hi = m - 1; }
  return lo;
}
// length symbol index (257..285) -> extra-bits count
function lenSymExtra(sym) { return LEN_EXTRA[sym - 257]; }
function lenSymBase(sym) { return LEN_BASE[sym - 257]; }

function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push({ f: freqs[i], s: i });
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0].s] = 1; return lengths; }
  if (used.length === 2) { lengths[used[0].s] = 1; lengths[used[1].s] = 1; return lengths; }
  used.sort((a, b) => a.f - b.f || a.s - b.s);
  // package-merge (length-limited Huffman): always yields a complete code
  const counts = new Int32Array(n);
  const idxOf = new Map();
  used.forEach((u, k) => idxOf.set(u.s, k));
  const countRef = (el, depth) => {
    if (el.s !== undefined) { counts[idxOf.get(el.s)]++; return; }
    countRef(el.a, depth), countRef(el.b, depth);
  };
  let packages = [];
  const nsel = 2 * (used.length - 1);
  for (let level = 1; level <= maxLen; level++) {
    const sel = [];
    let si = 0, pi = 0;
    while (sel.length < nsel) {
      const hasS = si < used.length, hasP = pi < packages.length;
      if (!hasS && !hasP) break;
      if (hasS && (!hasP || used[si].f <= packages[pi].f)) sel.push(used[si++]);
      else sel.push(packages[pi++]);
    }
    packages = [];
    for (let k = 0; k + 1 < sel.length; k += 2)
      packages.push({ f: sel[k].f + sel[k + 1].f, a: sel[k], b: sel[k + 1] });
    if (level === maxLen || packages.length === 0) {
      for (const el of sel) countRef(el, 0);
      break;
    }
  }
  for (let k = 0; k < used.length; k++) lengths[used[k].s] = counts[k];
  return lengths;
}
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const bl = new Int32Array(maxLen + 2);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) bl[lengths[i]]++;
  const next = new Int32Array(maxLen + 2);
  let c = 0;
  for (let l = 1; l <= maxLen; l++) { c = (c + bl[l - 1]) << 1; next[l] = c; }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = next[lengths[i]]++;
  return codes;
}
function revCode(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) if (code & (1 << i)) r |= 1 << (len - 1 - i);
  return r;
}
class BitWriter {
  constructor(cap) { this.buf = Buffer.allocUnsafe(cap); this.pos = 0; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  flush() {
    if (this.nbits > 0) { this.buf[this.pos++] = this.acc & 0xff; this.acc = 0; this.nbits = 0; }
    return this.buf.subarray(0, this.pos);
  }
}
function rleCodeLengths(lengths, maxLenSym) {
  const seq = [];
  for (let i = 0; i < maxLenSym;) {
    const v = lengths[i] || 0;
    let run = 1;
    while (i + run < maxLenSym && (lengths[i + run] || 0) === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) { const r = Math.min(run, 138); seq.push([18, r - 11]); run -= r; }
      while (run >= 3) { const r = Math.min(run, 10); seq.push([17, r - 3]); run -= r; }
      while (run-- > 0) seq.push([0, 0]);
    } else {
      seq.push([v, 0]); run--;
      while (run >= 3) { const r = Math.min(run, 6); seq.push([16, r - 3]); run -= r; }
      while (run-- > 0) seq.push([v, 0]);
    }
  }
  return seq;
}
function writeDynHeader(bw, freq, distFreq, bfinal) {
  bw.write(bfinal ? 1 : 0, 1);
  bw.write(2, 2);
  const llLen = huffmanLengths(freq, 15);
  const dlLen = huffmanLengths(distFreq, 15);
  let nlen = 286; while (nlen > 257 && !llLen[nlen - 1]) nlen--;
  let ndist = 30; while (ndist > 1 && !dlLen[ndist - 1]) ndist--;
  bw.write(nlen - 257, 5);
  bw.write(ndist - 1, 5);
  const seqL = rleCodeLengths(llLen, nlen);
  const seqD = rleCodeLengths(dlLen, ndist);
  const clFreq = new Int32Array(19);
  for (const [s] of seqL) clFreq[s]++;
  for (const [s] of seqD) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19; while (hclen > 4 && !clLen[CLC_ORDER[hclen - 1]]) hclen--;
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) {
    bw.write(clLen[CLC_ORDER[i]], 3);
  }
  const wr = (seq) => {
    for (const [s, ex] of seq) {
      bw.write(revCode(clCode[s], clLen[s]), clLen[s]);
      if (s === 16) bw.write(ex, 2); else if (s === 17) bw.write(ex, 3); else if (s === 18) bw.write(ex, 7);
    }
  };
  wr(seqL); wr(seqD);
  return { llLen, dlLen };
}
function emitTokens(bw, toks, from, to, lens) {
  const llLen = lens.llLen, dlLen = lens.dlLen;
  const llCode = canonicalCodes(llLen), dlCode = canonicalCodes(dlLen);
  for (let i = from; i < to; i++) {
    const t = toks[i];
    if (t >= 0) bw.write(revCode(llCode[t], llLen[t]), llLen[t]);
    else {
      const tl = -t;
      const len = tl >>> 16, dist = tl & 0xffff;
      const lc = 257 + lenCode(len);
      bw.write(revCode(llCode[lc], llLen[lc]), llLen[lc]);
      const eb = lenSymExtra(lc);
      if (eb) bw.write(len - lenSymBase(lc), eb);
      const dc = distCode(dist);
      bw.write(revCode(dlCode[dc], dlLen[dc]), dlLen[dc]);
      const de = DIST_EXTRA[dc];
      if (de) bw.write(dist - DIST_BASE[dc], de);
    }
  }
  bw.write(revCode(llCode[256], llLen[256]), llLen[256]);
}

// ---------- LZ77 + DP optimal parse ----------
function greedyStats(data, chainMax, lf, df) {
  let WORK = 0;
  const n = data.length;
  const head = new Int32Array(32768).fill(-1), prev = new Int32Array(n);
  const H = (i) => ((data[i] | (data[i + 1] << 8) | (data[i + 2] << 16)) * 2654435761 >>> 17) & 32767;
  let i = 0;
  while (i < n) {
    const maxLen = Math.min(258, n - i);
    let bestLen = 2, bestDist = 0;
    if (maxLen >= 3) {
      let cand = head[H(i)], chain = chainMax;
      while (cand >= 0 && chain-- > 0) {
        if (i - cand > 32768) break;
        WORK++;
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        WORK += l;
        if (l > bestLen) { bestLen = l; bestDist = i - cand; if (l >= 258) break; }
        cand = prev[cand];
      }
    }
    if (bestLen < 3) { lf[data[i]]++; if (i + 2 < n) { const hh = H(i); prev[i] = head[hh]; head[hh] = i; } i++; }
    else {
      lf[257 + lenCode(bestLen)]++; df[distCode(bestDist)]++;
      const end = i + bestLen, step = bestLen >= 64 ? 8 : (bestLen >= 16 ? 2 : 1);
      for (let j = i; j < end; j += step) if (j + 2 < n) { const hh = H(j); prev[j] = head[hh]; head[hh] = j; }
      i = end;
    }
  }
  return WORK;
}
function dpParse(data, litCost, lenCost, distCost, chainMax, distCands, fullTrans, lenBits, strides, cache) {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1), prev = new Int32Array(n);
  const cost = new Float64Array(n + 1).fill(Infinity);
  cost[0] = 0;
  const bpTok = new Int32Array(n + 1), bpPos = new Int32Array(n + 1);
  const H = (i) => ((data[i] | (data[i + 1] << 8) | (data[i + 2] << 16)) * 2654435761 >>> 17) & 32767;
  const dists = new Int32Array(distCands), lens = new Int32Array(distCands);
  // boundary-transition tables: per length-code lc -> [base, end-cut logic], and tok-prefix
  const tBase = new Int32Array(287), tEnd = new Int32Array(287), tNxt = new Int32Array(287), tEb = new Int32Array(287), tTok = new Int32Array(287);
  for (let lc = 257; lc <= 285; lc++) {
    const base = lenSymBase(lc);
    const nxt = lc < 285 ? lenSymBase(lc + 1) - 1 : 258;
    tBase[lc] = base; tNxt[lc] = nxt; tEb[lc] = lenSymExtra(lc);
    tTok[lc] = -(base << 16);
  }
  for (let i = 0; i < n; i++) {
    const maxLen = Math.min(258, n - i);
    let nc = 0;
    if (maxLen >= 3) {
      if (cache && cache.counts[i] > 0) {
        nc = cache.counts[i];
        const cb = i * cache.dc;
        for (let k = 0; k < nc; k++) { dists[k] = cache.dists[cb + k]; lens[k] = cache.lens[cb + k]; }
      } else {
      // keep the dcands LONGEST matches (prefer shorter distance on ties), not the nearest
      let cand = head[H(i)], chain = chainMax;
      let worstL = 0;
      while (cand >= 0 && chain-- > 0) {
        if (i - cand > 32768) break;
        const d = i - cand;
        if (nc < distCands || (worstL < maxLen && data[cand + worstL] === data[i + worstL])) {
          let dup = false;
          for (let k = 0; k < nc; k++) if (dists[k] === d) { dup = true; break; }
          if (!dup) {
            let l = 0;
            while (l < maxLen && data[cand + l] === data[i + l]) l++;
            if (l >= 3) {
              if (nc < distCands) {
                dists[nc] = d; lens[nc] = l; nc++;
                if (nc === distCands) { worstL = maxLen + 1; for (let k = 0; k < nc; k++) if (lens[k] < worstL) worstL = lens[k]; }
              } else {
                // replace the worst
                let wi = 0;
                for (let k = 1; k < nc; k++) if (lens[k] < lens[wi] || (lens[k] === lens[wi] && dists[k] > dists[wi])) wi = k;
                dists[wi] = d; lens[wi] = l;
                worstL = maxLen + 1;
                for (let k = 0; k < nc; k++) if (lens[k] < worstL) worstL = lens[k];
              }
              if (l >= maxLen) break;
            }
          }
        }
        cand = prev[cand];
      }
      if (cache) {
        const cb = i * cache.dc;
        for (let k = 0; k < nc; k++) { cache.dists[cb + k] = dists[k]; cache.lens[cb + k] = lens[k]; }
        cache.counts[i] = nc;
      }
      }
    }
    // literal
    {
      const c = cost[i] + litCost[data[i]];
      if (c < cost[i + 1]) { cost[i + 1] = c; bpTok[i + 1] = data[i]; bpPos[i + 1] = i; }
    }
    // stride-seeded distance candidates (image rows repeat)
    if (maxLen >= 3 && strides && !(cache && cache.counts[i] > 0)) {
      for (let si = 0; si < strides.length; si++) {
        const d = strides[si];
        if (d > i || d > 32768) continue;
        let dup = false;
        for (let k = 0; k < nc; k++) if (dists[k] === d) { dup = true; break; }
        if (dup) continue;
        const cand = i - d;
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l >= 3 && nc < distCands) { dists[nc] = d; lens[nc] = l; nc++; }
      }
    }
    // matches for each candidate dist
    for (let ci = 0; ci < nc; ci++) {
      const d = dists[ci], lmax = lens[ci];
      const dc = distCode(d);
      const dcost = distCost[dc] + DIST_EXTRA[dc];
      if (fullTrans) {
        for (let l = 3; l <= lmax; l++) {
          const c = cost[i] + lenBits[l] + dcost;
          if (c < cost[i + l]) { cost[i + l] = c; bpTok[i + l] = -((l << 16) | d); bpPos[i + l] = i; }
        }
      } else {
        let lc = 257 + lenCode(3);
        const ci = cost[i];
        for (; lc <= 285; lc++) {
          const base = tBase[lc];
          if (base > lmax) break;
          const eb = tEb[lc];
          const cBase = ci + lenCost[lc] + eb + dcost;
          const end = Math.min(lmax, tNxt[lc]);
          if (cBase < cost[i + base]) { cost[i + base] = cBase; bpTok[i + base] = -((base << 16) | d); bpPos[i + base] = i; }
          if (eb > 0 && end > base) {
            const stride = eb >= 4 ? 8 : 4;
            for (let l = base + stride; l < end; l += stride) {
              if (cBase < cost[i + l]) { cost[i + l] = cBase; bpTok[i + l] = -((l << 16) | d); bpPos[i + l] = i; }
            }
            if (cBase < cost[i + end]) { cost[i + end] = cBase; bpTok[i + end] = -((end << 16) | d); bpPos[i + end] = i; }
          }
        }
      }
    }
    if (i + 2 < n) { const hh = H(i); prev[i] = head[hh]; head[hh] = i; }
  }
  const toks = new Int32Array(n);
  let nt = 0, i = n;
  while (i > 0) { toks[nt++] = bpTok[i]; i = bpPos[i]; }
  for (let a = 0, b = nt - 1; a < b; a++, b--) { const t = toks[a]; toks[a] = toks[b]; toks[b] = t; }
  return { toks, nt };
}
function statsOf(toks, from, to, lf, df) {
  for (let i = from; i < to; i++) {
    const t = toks[i];
    if (t >= 0) lf[t]++;
    else { const tl = -t; lf[257 + lenCode(tl >>> 16)]++; df[distCode(tl & 0xffff)]++; }
  }
}
function bitsEstimate(toks, nt) {
  return blockBitsFor(toks, 0, nt);
}
function blockBitsFor(toks, from, to) {
  const lf = new Int32Array(286), df = new Int32Array(30);
  lf[256]++;
  statsOf(toks, from, to, lf, df);
  const ll = huffmanLengths(lf, 15), dl = huffmanLengths(df, 15);
  let bits = 90;
  const seqL = rleCodeLengths(ll, 286);
  const seqD = rleCodeLengths(dl, 30);
  const clFreq = new Int32Array(19);
  for (const [st] of seqL) clFreq[st]++;
  for (const [st] of seqD) clFreq[st]++;
  const clLen = huffmanLengths(clFreq, 7);
  for (const [st] of seqL) bits += clLen[st];
  for (const [st] of seqD) bits += clLen[st];
  for (let st = 0; st < 286; st++) if (lf[st]) bits += lf[st] * (ll[st] + (st >= 257 ? lenSymExtra(st) : 0));
  for (let st = 0; st < 30; st++) if (df[st]) bits += df[st] * (dl[st] + DIST_EXTRA[st]);
  return bits;
}
function planSplit(toks, nt) {
  const whole = blockBitsFor(toks, 0, nt);
  let best = { blocks: [[0, nt]], bits: whole };
  for (const parts of [2, 4, 8, 16]) {
    if (nt / parts < 4000) break;
    const blocks = [];
    let bits = 0;
    for (let k = 0; k < parts; k++) {
      const a = Math.floor((nt * k) / parts), b = Math.floor((nt * (k + 1)) / parts);
      blocks.push([a, b]);
      bits += blockBitsFor(toks, a, b);
    }
    if (bits < best.bits) best = { blocks, bits };
  }
  return best;
}
function deflateCustomIt(data, chainMax, distCands, fullTrans, iters) {
  return deflateCustom(data, chainMax, distCands, fullTrans, iters);
}
function deflateCustom(data, chainIn, distCands, fullTrans, iters = 2, stride = 0) {
  const lf = new Int32Array(286), df = new Int32Array(30);
  lf[256]++;
  const W1 = greedyStats(data, 32, lf, df);
  // deterministic work budget: cap chain so total DP walk work stays bounded (no clock reads)
  const chainMax = Math.max(32, Math.min(chainIn, Math.floor(1900000000 / Math.max(1, W1))));
  const ll = huffmanLengths(lf, 15), dl = huffmanLengths(df, 15);
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = ll[b] || 12;
  const lenCost = new Float64Array(286), distCost = new Float64Array(30);
  for (let c = 0; c < 286; c++) lenCost[c] = ll[c] || 15;
  for (let c = 0; c < 30; c++) distCost[c] = dl[c] || 15;
  const lenBits = new Float64Array(259);
  for (let l = 3; l <= 258; l++) { const lcx = 257 + lenCode(l); lenBits[l] = lenCost[lcx] + lenSymExtra(lcx); }
  let toks = null, nt = 0;
  let cache = null;
  for (let iter = 0; iter < iters; iter++) {
    const strides = stride > 0 ? [stride, stride * 2, stride * 4] : null;
    if (cache === null && data.length <= 1300000) {
      cache = { dc: distCands, dists: new Int32Array(data.length * distCands), lens: new Int32Array(data.length * distCands), counts: new Int32Array(data.length) };
      ({ toks, nt } = dpParse(data, litCost, lenCost, distCost, chainMax, distCands, fullTrans, lenBits, strides, cache));
    } else ({ toks, nt } = dpParse(data, litCost, lenCost, distCost, chainMax, distCands, fullTrans, lenBits, null, cache));
      const lf2 = new Int32Array(286), df2 = new Int32Array(30);
    lf2[256]++;
    statsOf(toks, 0, nt, lf2, df2);
    const ll2 = huffmanLengths(lf2, 15), dl2 = huffmanLengths(df2, 15);
    for (let b = 0; b < 256; b++) litCost[b] = ll2[b] || 12;
    for (let c = 0; c < 286; c++) lenCost[c] = ll2[c] || 15;
    for (let c = 0; c < 30; c++) distCost[c] = dl2[c] || 15;
    for (let l = 3; l <= 258; l++) { const lcx = 257 + lenCode(l); lenBits[l] = lenCost[lcx] + lenSymExtra(lcx); }
  }
  const { blocks, bits } = planSplit(toks, nt);
  const bw = new BitWriter(Math.ceil(bits / 8) + 65536);
  bw.buf[0] = 0x78; bw.buf[1] = 0x9c; bw.pos = 2;
  for (let bi = 0; bi < blocks.length; bi++) {
    const [a, b] = blocks[bi];
    const lf3 = new Int32Array(286), df3 = new Int32Array(30);
    lf3[256]++;
    statsOf(toks, a, b, lf3, df3);
    const lens = writeDynHeader(bw, lf3, df3, bi === blocks.length - 1);
    if (bi === 0) globalThis.DPDBG = { toks, nt, lens };
    emitTokens(bw, toks, a, b, lens);
  }
  const body = bw.flush();
  const out = Buffer.alloc(body.length + 4);
  body.copy(out, 0);
  const ad = adler32(data);
  out[body.length] = (ad >>> 24) & 0xff;
  out[body.length + 1] = (ad >>> 16) & 0xff;
  out[body.length + 2] = (ad >>> 8) & 0xff;
  out[body.length + 3] = ad & 0xff;
  return out;
}

// ---------- candidates ----------
function makePng(w, h, ct, plte, trns, idat) {
  const crcTable = [];
  for (let n2 = 0; n2 < 256; n2++) { let c = n2; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n2] = c >>> 0; }
  const crc = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const body = Buffer.concat([head.subarray(4), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(body), 0);
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = ct; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const chunks = [['IHDR', ihdr]];
  if (plte) chunks.push(['PLTE', plte]);
  if (trns) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', Buffer.alloc(0)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks.map(([t, d]) => chunk(t, d))]);
}
function pairsRow(row) {
  const seen = new Set();
  for (let i = 1; i < row.length; i++) seen.add((row[i - 1] << 8) | row[i]);
  return seen.size;
}
function pairsFilter(samples, nRows, rowBytes, bpp) {
  const out = Buffer.alloc(nRows * (rowBytes + 1));
  for (let y = 0; y < nRows; y++) {
    let best = 0, bestN = Infinity;
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    for (let t = 0; t < 5; t++) {
      const row = applyFilterRow(cur, prev, rowBytes, bpp, t);
      const nn = pairsRow(row);
      if (nn < bestN) { bestN = nn; best = t; }
    }
    out[y * (rowBytes + 1)] = best;
    applyFilterRow(cur, prev, rowBytes, bpp, best).copy(out, y * (rowBytes + 1) + 1);
  }
  return out;
}
function buildCandidates(rgba, w, h) {
  const n = w * h;
  let allOpq = true, allGrey = true;
  const colorSet = new Map();
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2], a = rgba[o + 3];
    if (a !== 255) allOpq = false;
    if (r !== g || g !== b) allGrey = false;
    const k = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    colorSet.set(k, (colorSet.get(k) || 0) + 1);
  }
  const forms = [];
  const many = colorSet.size > 256;
  const mkPal = (order) => {
    const entries = [...colorSet.entries()].map(([k, cnt]) => ({ r: (k >>> 24) & 0xff, g: (k >>> 16) & 0xff, b: (k >>> 8) & 0xff, a: k & 0xff, cnt, k }));
    entries.sort((p, q) => {
      const ta = p.a === 255 ? 1 : 0, tb = q.a === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && p.a !== q.a) return p.a - q.a;
      if (order === 'luminance') return (p.r * 299 + p.g * 587 + p.b * 114) - (q.r * 299 + q.g * 587 + q.b * 114) || p.k - q.k;
      return q.cnt - p.cnt || p.k - q.k;
    });
    const pal = Buffer.alloc(entries.length * 3);
    const lookup = new Map();
    entries.forEach((en, i) => { pal[i * 3] = en.r; pal[i * 3 + 1] = en.g; pal[i * 3 + 2] = en.b; lookup.set(en.k, i); });
    let lastT = 0;
    entries.forEach((en, i) => { if (en.a !== 255) lastT = i + 1; });
    const trns = lastT === 0 ? null : Buffer.alloc(lastT);
    for (let i = 0; i < lastT; i++) trns[i] = entries[i].a;
    const raw = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      raw[i] = lookup.get(((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0);
    }
    return { ct: 3, bpp: 1, raw, plte: pal, trns };
  };
  if (!many) {
    const pc = mkPal('count');
    pc.filters = [0];
    forms.push(pc);
    if (!allGrey) {
      const pl = mkPal('luminance');
      pl.filters = [0, 'minsum', 'brute'];
      forms.push(pl);
      return forms; // palette beats RGB for non-grey
    }
  }
  const key = allOpq ? null : transparentKeyOf(rgba, allGrey);
  let ct, trns = null;
  if (allGrey) {
    ct = allOpq || key !== null ? 0 : 4;
    if (key !== null) trns = Buffer.of(0, key);
  } else {
    ct = allOpq || key !== null ? 2 : 6;
    if (key !== null) trns = Buffer.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const raw = Buffer.alloc(n * bpp);
  if (ct === 6) rgba.copy(raw, 0, 0, n * 4);
  else if (ct === 2) for (let i = 0; i < n; i++) { raw[i * 3] = rgba[i * 4]; raw[i * 3 + 1] = rgba[i * 4 + 1]; raw[i * 3 + 2] = rgba[i * 4 + 2]; }
  else if (ct === 0) for (let i = 0; i < n; i++) raw[i] = rgba[i * 4];
  else if (ct === 4) for (let i = 0; i < n; i++) { raw[i * 2] = rgba[i * 4]; raw[i * 2 + 1] = rgba[i * 4 + 3]; }
  forms.push({ ct, bpp, raw, plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}
function transparentKeyOf(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function strideOf(form, w) { return w * form.bpp + 1; }
function optimizeInstance(inPath) {
    const { w, h, rgba } = readStoredPng(inPath);
  const forms = buildCandidates(rgba, w, h);
  const chunkBytes = (f) => (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);
  const scored = [];
  for (const f of forms) {
    const rb = w * f.bpp;
    for (const choice of f.filters) {
      if (choice === 'minsum' && f.ct !== 3) continue;
      if (choice === 3 && f.ct !== 0) continue;
      let filtered;
      if (choice === 'minsum') filtered = heuristicFilter(f.raw, h, rb, f.bpp);
      else if (choice === 'pairs') filtered = pairsFilter(f.raw, h, rb, f.bpp);
      else if (choice === 'brute') filtered = bruteFilter(f.raw, h, rb, f.bpp, f.bpp >= 3 ? 1 : 2);
      else filtered = applyFilter(f.raw, h, rb, f.bpp, choice);
      const z6 = deflateSync(filtered, { level: 6, memLevel: 8 }).length;
      scored.push({ f, choice, filtered, size: z6 + chunkBytes(f) + 57 });
    }
  }
  scored.sort((a, b) => a.size - b.size);
  const win = scored[0];
  const finals = [{ idat: deflateSync(win.filtered, { level: 9, memLevel: 9 }), size: 0 }];
  {
    const n = win.filtered.length;
    const iters = n <= 1200000 ? 2 : 1;
    const chain = n <= 1200000 ? 1024 : 64;
    const full = n <= 1200000;
    try {
          let cu = deflateCustom(win.filtered, chain, 6, full, iters);
      try {
        const back = inflateSync(cu);
        if (!back.equals(win.filtered)) throw new Error('mismatch');
      } catch (e) {
        console.error('DP roundtrip FAIL', e.message, '— falling back to zlib9');
        cu = deflateSync(win.filtered, { level: 9, memLevel: 9 });
      }
          finals.push({ idat: cu, size: 0 });
    } catch (e) { console.error('DPERR', e.message); }
  }
  let bestFinal = finals[0];
  if (finals[1] && finals[1].idat.length < bestFinal.idat.length) bestFinal = finals[1];
  return makePng(w, h, win.f.ct, win.f.plte, win.f.trns, bestFinal.idat);
}
// ---------- main ----------
for (const id of readdirSync(I).sort()) {
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), optimizeInstance(join(I, id, 'image.png')));
}
