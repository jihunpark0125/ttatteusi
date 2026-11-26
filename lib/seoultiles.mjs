// 서울 사전 구축 데이터 (data/seoul/) — 약 1.1km × 1.1km 타일, gzip JSON
// 타일 내용: { b: [[id, 높이, 실측여부, lat,lng,...]], w: [[id, 플래그, lat,lng,...]], s: [[종류, 이름, lat, lng, 운영시간]] }
// 길 플래그 비트: 1 실내·지하, 2 계단, 4 지붕(아케이드), 8 간선 차도, 16 보행망 제외(실내 표시용만)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const GRID = { S: 37.40, N: 37.72, W: 126.72, E: 127.285, DLAT: 0.01, DLNG: 0.0125 };
GRID.ROWS = Math.ceil((GRID.N - GRID.S) / GRID.DLAT);
GRID.COLS = Math.ceil((GRID.E - GRID.W) / GRID.DLNG);
export const FLAG = { indoor: 1, steps: 2, covered: 4, major: 8, noNet: 16 };

export const SEOUL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'seoul');
const TILE_DIR = path.join(SEOUL_DIR, 'tiles');
const MANIFEST = path.join(SEOUL_DIR, 'manifest.json');

export const tileRow = (lat) => Math.floor((lat - GRID.S) / GRID.DLAT);
export const tileCol = (lng) => Math.floor((lng - GRID.W) / GRID.DLNG);
export const tileFile = (r, c) => path.join(TILE_DIR, `${r}_${c}.json.gz`);

let manifest;
export function seoulManifest() {
  if (manifest === undefined) { try { manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch { manifest = null; } }
  return manifest;
}
// bbox = [south, west, north, east]
export function seoulReady(bbox) {
  const m = seoulManifest();
  return !!m && bbox[0] >= GRID.S && bbox[2] <= GRID.N && bbox[1] >= GRID.W && bbox[3] <= GRID.E;
}

const tileCache = new Map(); // 최근 사용 타일 (LRU 근사)
function loadTile(r, c) {
  const k = r + '_' + c;
  if (tileCache.has(k)) { const v = tileCache.get(k); tileCache.delete(k); tileCache.set(k, v); return v; }
  let v = null;
  const f = tileFile(r, c);
  if (fs.existsSync(f)) v = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString('utf8'));
  tileCache.set(k, v);
  // 압축 푼 타일은 꽤 커서 상한을 낮게 (6km 도보 검색 범위 ≈ 30타일)
  while (tileCache.size > Number(process.env.TILE_CACHE_MAX || 60)) tileCache.delete(tileCache.keys().next().value);
  return v;
}

const pairs = (flat, from) => { const out = []; for (let i = from; i < flat.length; i += 2) out.push([flat[i], flat[i + 1]]); return out; };

// Overpass 경로(osmFeatures)와 같은 모양으로 반환
export function seoulFeatures(bbox) {
  const [s, w, n, e] = bbox;
  const r0 = Math.max(0, tileRow(s)), r1 = Math.min(GRID.ROWS - 1, tileRow(n));
  const c0 = Math.max(0, tileCol(w)), c1 = Math.min(GRID.COLS - 1, tileCol(e));
  const seenB = new Set(), seenW = new Set(), seenS = new Set();
  const out = { buildings: [], ways: [], indoorWays: [], spots: [], realHeight: 0, source: 'seoul-tiles' };
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
    const t = loadTile(r, c);
    if (!t) continue;
    for (const b of t.b) {
      if (seenB.has(b[0])) continue; seenB.add(b[0]);
      out.buildings.push({ ring: pairs(b, 3), height: b[1] });
      if (b[2]) out.realHeight++;
    }
    for (const wy of t.w) {
      if (seenW.has(wy[0])) continue; seenW.add(wy[0]);
      const f = wy[1], pts = pairs(wy, 2);
      if (f & FLAG.indoor) out.indoorWays.push(pts);
      if (!(f & FLAG.noNet)) out.ways.push({ pts, indoor: f & FLAG.indoor ? 1 : 0, steps: f & FLAG.steps ? 1 : 0, covered: f & FLAG.covered ? 1 : 0, major: f & FLAG.major ? 1 : 0 });
    }
    for (const sp of t.s) {
      const k = sp[0] + sp[2] + ',' + sp[3];
      if (seenS.has(k)) continue; seenS.add(k);
      out.spots.push({ kind: sp[0], name: sp[1], lat: sp[2], lng: sp[3], hours: sp[4] || undefined });
    }
  }
  return out;
}
