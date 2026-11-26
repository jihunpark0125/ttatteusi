// 서울 OSM 추출본(PBF) → 따뜨시 타일 데이터 (data/seoul/)
// 사용법: node scripts/build-seoul.mjs [data/raw/Seoul.osm.pbf]
// 출처 파일: https://download.bbbike.org/osm/bbbike/Seoul/Seoul.osm.pbf (© OpenStreetMap 기여자, ODbL)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readPbf } from '../lib/pbf.mjs';
import { buildingHeight, hasRealHeight, isBuilding, walkWay, spotKind, spotName } from '../lib/osmfeatures.mjs';
import { GRID, FLAG, SEOUL_DIR, tileRow, tileCol, tileFile } from '../lib/seoultiles.mjs';

const src = process.argv[2] || 'data/raw/Seoul.osm.pbf';
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const inGrid = (lat, lng) => lat >= GRID.S && lat < GRID.N && lng >= GRID.W && lng < GRID.E;
const r6 = (v) => Math.round(v * 1e6) / 1e6;

// ① 관계(멀티폴리곤 건물): 바깥 테두리 way 를 건물로 취급
const relOuter = new Map(); // wayId → 관계 태그
readPbf(src, {
  relation(id, members, tags) {
    if (tags.type !== 'multipolygon' || !isBuilding(tags)) return;
    for (const m of members) if (m.type === 1 && (m.role === 'outer' || m.role === '')) relOuter.set(m.id, tags);
  },
});
log('멀티폴리곤 건물 테두리', relOuter.size);

// ② 노드 좌표(정렬된 id → 이진 탐색) + 온기 스팟 + way 처리
let cap = 6_000_000, nN = 0;
let ids = new Float64Array(cap), lats = new Int32Array(cap), lons = new Int32Array(cap);
let sorted = true;
const tiles = new Map(); // "r_c" → { b:[], w:[], s:[] }
const tileOf = (r, c) => { const k = r + '_' + c; let t = tiles.get(k); if (!t) tiles.set(k, (t = { b: [], w: [], s: [] })); return t; };
const stats = { buildings: 0, realHeight: 0, ways: 0, indoor: 0, spots: {}, missingNodes: 0 };

function find(id) {
  let lo = 0, hi = nN - 1;
  while (lo <= hi) { const m = (lo + hi) >> 1; const v = ids[m]; if (v === id) return m; if (v < id) lo = m + 1; else hi = m - 1; }
  return -1;
}
function geom(refs) {
  const flat = [];
  for (const ref of refs) {
    const i = find(ref);
    if (i < 0) { stats.missingNodes++; continue; }
    flat.push(lats[i] / 1e7, lons[i] / 1e7);
  }
  return flat;
}
function place(flat, kind, rec) {
  let s = 90, n = -90, w = 180, e = -180;
  for (let i = 0; i < flat.length; i += 2) { s = Math.min(s, flat[i]); n = Math.max(n, flat[i]); w = Math.min(w, flat[i + 1]); e = Math.max(e, flat[i + 1]); }
  if (n < GRID.S || s >= GRID.N || e < GRID.W || w >= GRID.E) return false; // 범위 밖
  const r0 = Math.max(0, tileRow(s)), r1 = Math.min(GRID.ROWS - 1, tileRow(n));
  const c0 = Math.max(0, tileCol(w)), c1 = Math.min(GRID.COLS - 1, tileCol(e));
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) tileOf(r, c)[kind].push(rec);
  return true;
}

readPbf(src, {
  node(id, lat, lon, tags) {
    if (nN === cap) {
      cap *= 2;
      const a = new Float64Array(cap); a.set(ids); ids = a;
      const b = new Int32Array(cap); b.set(lats); lats = b;
      const c = new Int32Array(cap); c.set(lons); lons = c;
    }
    if (nN && id < ids[nN - 1]) sorted = false;
    ids[nN] = id; lats[nN] = Math.round(lat * 1e7); lons[nN] = Math.round(lon * 1e7); nN++;
    const kind = spotKind(tags);
    if (kind && inGrid(lat, lon)) {
      tileOf(tileRow(lat), tileCol(lon)).s.push([kind, spotName(kind, tags), r6(lat), r6(lon), tags.opening_hours || '']);
      stats.spots[kind] = (stats.spots[kind] || 0) + 1;
    }
  },
  way(id, refs, tags) {
    if (!sorted) throw new Error('PBF 노드가 id 순으로 정렬돼 있지 않습니다 (osmium sort 필요)');
    const relTags = relOuter.get(id);
    if (isBuilding(tags) || relTags) {
      const t = isBuilding(tags) ? tags : relTags;
      const flat = geom(refs);
      if (flat.length < 6) return;
      const real = hasRealHeight(t) ? 1 : 0;
      if (place(flat, 'b', [id, +buildingHeight(t).toFixed(1), real, ...flat.map(r6)])) { stats.buildings++; stats.realHeight += real; }
      return;
    }
    if (tags.highway) {
      const wk = walkWay(tags);
      if (!wk) return;
      const flat = geom(refs);
      if (flat.length < 4) return;
      const f = (wk.indoor ? FLAG.indoor : 0) | (wk.steps ? FLAG.steps : 0) | (wk.covered ? FLAG.covered : 0) | (wk.major ? FLAG.major : 0) | (wk.skipNetwork ? FLAG.noNet : 0);
      if (place(flat, 'w', [id, f, ...flat.map(r6)])) { stats.ways++; if (wk.indoor) stats.indoor++; }
      return;
    }
    if (tags.shop === 'mall') {
      const flat = geom(refs);
      if (!flat.length) return;
      let la = 0, ln = 0; for (let i = 0; i < flat.length; i += 2) { la += flat[i]; ln += flat[i + 1]; }
      la /= flat.length / 2; ln /= flat.length / 2;
      if (inGrid(la, ln)) { tileOf(tileRow(la), tileCol(ln)).s.push(['mall', tags.name || '쇼핑몰', r6(la), r6(ln), tags.opening_hours || '']); stats.spots.mall = (stats.spots.mall || 0) + 1; }
    }
  },
});
log('노드', nN.toLocaleString(), '· 건물', stats.buildings.toLocaleString(), '· 보행로', stats.ways.toLocaleString());

// ③ 타일 쓰기
fs.rmSync(path.join(SEOUL_DIR, 'tiles'), { recursive: true, force: true });
fs.mkdirSync(path.join(SEOUL_DIR, 'tiles'), { recursive: true });
let bytes = 0;
for (const [k, t] of tiles) {
  const [r, c] = k.split('_').map(Number);
  const gz = zlib.gzipSync(JSON.stringify(t), { level: 9 });
  fs.writeFileSync(tileFile(r, c), gz);
  bytes += gz.length;
}
const manifest = {
  source: path.basename(src), sourceUrl: 'https://download.bbbike.org/osm/bbbike/Seoul/Seoul.osm.pbf', license: 'ODbL © OpenStreetMap contributors',
  sourceModified: fs.statSync(src).mtime.toISOString(), built: new Date().toISOString(), grid: GRID, tiles: tiles.size,
  stats: { ...stats, realHeightPct: +(100 * stats.realHeight / Math.max(1, stats.buildings)).toFixed(1) }, sizeMB: +(bytes / 1048576).toFixed(1),
};
fs.writeFileSync(path.join(SEOUL_DIR, 'manifest.json'), JSON.stringify(manifest, null, 1));
log('타일', tiles.size, '개 ·', manifest.sizeMB, 'MB · 실측 높이 건물', manifest.stats.realHeightPct + '%', '· 스팟', JSON.stringify(stats.spots), '· 좌표 누락', stats.missingNodes);
