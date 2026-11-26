// 서울시 쉼터 데이터 (서울 열린데이터광장 OpenAPI)
//  - 한파쉼터  TbGtnCwP   : 위경도(LAT/LOT), 비고(RMRK)에 운영시간 일부
//  - 기후동행쉼터 tbClicomCnt : EPSG:5186 좌표, 운영시간(OPER_HR)
// 인증키(SEOUL_OPEN_KEY)가 없으면 공개 샘플키로 5건만 받아짐 → 사실상 키 필요
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAD = Math.PI / 180;

// ───────────── EPSG:5186 (GRS80 중부원점, FN 600000) → WGS84 위경도 ─────────────
// 횡메르카토르 역변환 (Snyder, Map Projections — A Working Manual, 식 8-12~8-18)
export function epsg5186ToWgs84(x, y) {
  const a = 6378137, f = 1 / 298.257222101, e2 = 2 * f - f * f, ep2 = e2 / (1 - e2);
  const k0 = 1, lat0 = 38 * RAD, lon0 = 127 * RAD, FE = 200000, FN = 600000;
  const M = (p) => a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * p
    - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * p)
    + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * p)
    - (35 * e2 ** 3 / 3072) * Math.sin(6 * p));
  const m = M(lat0) + (y - FN) / k0;
  const mu = m / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const p1 = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
    + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
  const s = Math.sin(p1), c = Math.cos(p1), t = Math.tan(p1);
  const C1 = ep2 * c * c, T1 = t * t, N1 = a / Math.sqrt(1 - e2 * s * s), R1 = (a * (1 - e2)) / Math.pow(1 - e2 * s * s, 1.5);
  const D = (x - FE) / (N1 * k0);
  const lat = p1 - ((N1 * t) / R1) * (D ** 2 / 2 - ((5 + 3 * T1 + 10 * C1 - 4 * C1 ** 2 - 9 * ep2) * D ** 4) / 24
    + ((61 + 90 * T1 + 298 * C1 + 45 * T1 ** 2 - 252 * ep2 - 3 * C1 ** 2) * D ** 6) / 720);
  const lon = lon0 + (D - ((1 + 2 * T1 + C1) * D ** 3) / 6 + ((5 - 2 * C1 + 28 * T1 - 3 * C1 ** 2 + 8 * ep2 + 24 * T1 ** 2) * D ** 5) / 120) / c;
  return [lat / RAD, lon / RAD];
}

// ───────────── 운영시간 글 → 요일별 시간 ─────────────
// "10:00~20:00", "평일 09시 ~ 18시", "09:00-21:00(주말 10:00~18:00)", "24시간"
export function parseHoursText(text) {
  if (!text) return null;
  const s = String(text);
  if (/24\s*시간|00:00\s*[~-]\s*24:00/.test(s)) return { wkdy: ['0000', '2400'], sat: ['0000', '2400'], sun: ['0000', '2400'] };
  const rng = /(\d{1,2})(?::(\d{2}))?\s*시?\s*[~\-]\s*(\d{1,2})(?::(\d{2}))?\s*시?/;
  const hhmm = (h, m) => String(h).padStart(2, '0') + (m || '00');
  const pick = (re) => { const m = s.match(re); return m ? [hhmm(m[1], m[2]), hhmm(m[3], m[4])] : null; };
  const wk = pick(new RegExp('평일[^0-9]{0,6}' + rng.source)) || pick(rng);
  if (!wk) return null;
  const we = pick(new RegExp('(?:주말|토요일|토)[^0-9]{0,8}' + rng.source));
  const weekendClosed = /주말[^,\n]{0,6}(휴무|미운영)|토[·,]?\s*일[^,\n]{0,6}(휴무|미운영)/.test(s);
  // 운영시간이 하나만 있으면 매일 같다고 보지 않고: 주말 정보가 없으면 주말은 '정보 없음'
  return { wkdy: wk, sat: we || (weekendClosed ? ['closed'] : null), sun: we || (weekendClosed ? ['closed'] : null), raw: s.slice(0, 80) };
}

// ───────────── 받아오기 + 하루 캐시 ─────────────
const CACHE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'cache', 'seoul-shelters.json');

async function fetchAll(fetchJson, key, service) {
  const rows = [];
  for (let start = 1; start < 20000; start += 1000) {
    const end = key === 'sample' ? 5 : start + 999;
    const j = await fetchJson(`http://openapi.seoul.go.kr:8088/${encodeURIComponent(key)}/json/${service}/${start}/${end}/`, {}, 15000);
    const body = j?.[service];
    if (!body) throw new Error(j?.RESULT?.MESSAGE || `${service} 응답 없음`);
    rows.push(...(body.row || []));
    if (key === 'sample' || rows.length >= body.list_total_count) break;
  }
  return rows;
}

export async function loadSeoulShelters(fetchJson, key) {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
    if (Date.now() - c.at < 24 * 3600000 && c.key === (key ? 'full' : 'sample')) return c.items;
  } catch { /* 캐시 없음 */ }
  const k = key || 'sample';
  const [cold, climate] = await Promise.all([fetchAll(fetchJson, k, 'TbGtnCwP'), fetchAll(fetchJson, k, 'tbClicomCnt')]);
  const items = [];
  for (const r of cold) {
    if (r.USE_YN && r.USE_YN !== 'Y') continue;
    if (!(r.LAT > 37 && r.LOT > 126)) continue;
    const hours = parseHoursText(r.RMRK);
    items.push({ kind: 'coldShelter', name: r.RESTAREA_NM, lat: r.LAT, lng: r.LOT, address: r.ROAD_NM_ADDR, facility: [r.FACILITY_TYPE1, r.FACILITY_TYPE2].filter(Boolean).join(' · '),
      ...(hours ? { week: hours } : {}), note: r.RMRK ? String(r.RMRK).replace(/\s+/g, ' ').slice(0, 100) : undefined, source: '서울시 한파쉼터' });
  }
  for (const r of climate) {
    if (!(r.MAP_COORD_X > 0 && r.MAP_COORD_Y > 0)) continue;
    const [lat, lng] = epsg5186ToWgs84(r.MAP_COORD_X, r.MAP_COORD_Y);
    // "평일 09:00~16:00"(은행)은 주말 휴무, "10:00~20:00"(KT)·"24시간"(CU)은 매일
    const h = r.OPER_HR || '';
    const wk = /^\s*평일/.test(h) ? parseHoursText(h) : null;
    items.push({ kind: 'climateShelter', name: r.CNT_NM, lat: +lat.toFixed(6), lng: +lng.toFixed(6), address: r.ROAD_NM_ADDR, facility: r.CNT_GB,
      ...(wk ? { week: { ...wk, sat: ['closed'], sun: ['closed'] } } : { hours: h || undefined }), source: '서울시 기후동행쉼터' });
  }
  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify({ at: Date.now(), key: key ? 'full' : 'sample', items }));
  return items;
}
