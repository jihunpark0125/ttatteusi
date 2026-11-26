// 최소 OSM PBF 리더 — 외부 의존성 없이 Node zlib + 직접 구현한 protobuf 디코더로 읽습니다.
// 형식: [4바이트 BE 길이][BlobHeader][Blob] 반복, Blob 안은 zlib 압축된 PrimitiveBlock.
// 참고: https://wiki.openstreetmap.org/wiki/PBF_Format
import fs from 'node:fs';
import zlib from 'node:zlib';

// ───────────── protobuf 기본 디코더 ─────────────
class Reader {
  constructor(buf, start = 0, end = buf.length) { this.b = buf; this.p = start; this.end = end; }
  get done() { return this.p >= this.end; }
  varint() {
    // 64비트까지 안전하게: 하위 28비트는 비트연산, 그 위는 곱셈으로 누적
    let b, lo = 0, shift = 0;
    do { b = this.b[this.p++]; lo |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80 && shift < 28);
    if (!(b & 0x80)) return lo >>> 0;
    let hi = 0, mul = 1;
    do { b = this.b[this.p++]; hi += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80);
    return (lo >>> 0) + hi * 268435456; // 2^28
  }
  svarint() { const v = this.varint(); return v % 2 === 1 ? -(v + 1) / 2 : v / 2; } // zigzag
  bytes() { const len = this.varint(); const s = this.p; this.p += len; return [s, this.p]; }
  skip(wt) {
    if (wt === 0) this.varint();
    else if (wt === 1) this.p += 8;
    else if (wt === 2) { const len = this.varint(); this.p += len; }
    else if (wt === 5) this.p += 4;
    else throw new Error('wire type ' + wt);
  }
  // 필드 순회: fn.call(reader, field, wireType)
  each(fn) { while (!this.done) { const k = this.varint(); fn.call(this, Math.floor(k / 8), k & 7); } }
}
const packed = (buf, [s, e], signed) => {
  const r = new Reader(buf, s, e), out = [];
  while (!r.done) out.push(signed ? r.svarint() : r.varint());
  return out;
};

// ───────────── 파일 → PrimitiveBlock 순회 ─────────────
function* blobs(file) {
  const buf = fs.readFileSync(file);
  let p = 0;
  while (p < buf.length) {
    const hlen = buf.readUInt32BE(p); p += 4;
    let type = '', datasize = 0;
    new Reader(buf, p, p + hlen).each(function (f, wt) {
      if (f === 1) { const [s, e] = this.bytes(); type = buf.toString('utf8', s, e); }
      else if (f === 3) datasize = this.varint();
      else this.skip(wt);
    });
    p += hlen;
    let raw = null, zdata = null;
    new Reader(buf, p, p + datasize).each(function (f, wt) {
      if (f === 1) { const [s, e] = this.bytes(); raw = buf.subarray(s, e); }
      else if (f === 3) { const [s, e] = this.bytes(); zdata = buf.subarray(s, e); }
      else this.skip(wt);
    });
    p += datasize;
    if (type === 'OSMData') yield raw || zlib.inflateSync(zdata);
  }
}

// PrimitiveBlock 하나를 해석해 콜백 호출
// handlers: { node(id, lat, lon, tags), way(id, refs, tags), relation(id, members, tags) } — 필요한 것만
export function readBlock(block, h) {
  const strings = [];
  const groups = [];
  let gran = 100, latOff = 0, lonOff = 0;
  new Reader(block).each(function (f, wt) {
    if (f === 1) {
      const [s, e] = this.bytes();
      new Reader(block, s, e).each(function (f2, wt2) {
        if (f2 === 1) { const [a, b] = this.bytes(); strings.push(block.toString('utf8', a, b)); } else this.skip(wt2);
      });
    } else if (f === 2) groups.push(this.bytes());
    else if (f === 17) gran = this.varint();
    else if (f === 19) latOff = this.varint();
    else if (f === 20) lonOff = this.varint();
    else this.skip(wt);
  });
  const coord = (v, off) => 1e-9 * (off + gran * v);
  const tagsOf = (keys, vals) => { const t = {}; for (let i = 0; i < keys.length; i++) t[strings[keys[i]]] = strings[vals[i]]; return t; };

  for (const [gs, ge] of groups) {
    new Reader(block, gs, ge).each(function (f, wt) {
      if (f === 2 && h.node) { // DenseNodes
        const [s, e] = this.bytes();
        let ids, lats, lons, kv = null;
        new Reader(block, s, e).each(function (f2, wt2) {
          if (f2 === 1) ids = packed(block, this.bytes(), true);
          else if (f2 === 8) lats = packed(block, this.bytes(), true);
          else if (f2 === 9) lons = packed(block, this.bytes(), true);
          else if (f2 === 10) kv = packed(block, this.bytes(), false);
          else this.skip(wt2);
        });
        let id = 0, la = 0, lo = 0, k = 0;
        for (let i = 0; i < ids.length; i++) {
          id += ids[i]; la += lats[i]; lo += lons[i];
          let tags = null;
          if (kv) { while (k < kv.length && kv[k] !== 0) { (tags ||= {})[strings[kv[k]]] = strings[kv[k + 1]]; k += 2; } k++; }
          h.node(id, coord(la, latOff), coord(lo, lonOff), tags);
        }
      } else if (f === 1 && h.node) { // 일반 Node
        const [s, e] = this.bytes();
        let id = 0, la = 0, lo = 0, keys = [], vals = [];
        new Reader(block, s, e).each(function (f2, wt2) {
          if (f2 === 1) id = this.svarint(); else if (f2 === 8) la = this.svarint(); else if (f2 === 9) lo = this.svarint();
          else if (f2 === 2) keys = packed(block, this.bytes()); else if (f2 === 3) vals = packed(block, this.bytes());
          else this.skip(wt2);
        });
        h.node(id, coord(la, latOff), coord(lo, lonOff), keys.length ? tagsOf(keys, vals) : null);
      } else if (f === 3 && h.way) {
        const [s, e] = this.bytes();
        let id = 0, keys = [], vals = [], refs = [];
        new Reader(block, s, e).each(function (f2, wt2) {
          if (f2 === 1) id = this.varint(); else if (f2 === 2) keys = packed(block, this.bytes());
          else if (f2 === 3) vals = packed(block, this.bytes()); else if (f2 === 8) refs = packed(block, this.bytes(), true);
          else this.skip(wt2);
        });
        for (let i = 1; i < refs.length; i++) refs[i] += refs[i - 1];
        h.way(id, refs, tagsOf(keys, vals));
      } else if (f === 4 && h.relation) {
        const [s, e] = this.bytes();
        let id = 0, keys = [], vals = [], roles = [], mem = [], types = [];
        new Reader(block, s, e).each(function (f2, wt2) {
          if (f2 === 1) id = this.varint(); else if (f2 === 2) keys = packed(block, this.bytes());
          else if (f2 === 3) vals = packed(block, this.bytes()); else if (f2 === 8) roles = packed(block, this.bytes());
          else if (f2 === 9) mem = packed(block, this.bytes(), true); else if (f2 === 10) types = packed(block, this.bytes());
          else this.skip(wt2);
        });
        for (let i = 1; i < mem.length; i++) mem[i] += mem[i - 1];
        h.relation(id, mem.map((m, i) => ({ id: m, type: types[i], role: strings[roles[i]] })), tagsOf(keys, vals));
      } else this.skip(wt);
    });
  }
}

export function readPbf(file, handlers) {
  for (const block of blobs(file)) readBlock(block, handlers);
}
