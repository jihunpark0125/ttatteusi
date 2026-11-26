// 따뜨시 서버 — 의존성 없는 Node 18+ 서버.
// 정적 파일 제공 + 외부 API 프록시(키 숨김, CORS 해결) + 경로 분석.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  makeProjector, haversine, buildBuildingIndex, analyzeRoute, routeCost,
  makeIndoorSegments, sunPosition, toKmaGrid,
} from './public/lib/analysis.js';
import { buildGraph, warmRoutes } from './lib/router.mjs';
import { buildingHeight, isBuilding, walkWay, spotKind, spotName } from './lib/osmfeatures.mjs';
import { seoulFeatures, seoulReady, seoulManifest } from './lib/seoultiles.mjs';
import { feelTemp, estimateRadiation, coldScore, COLD_MINUTE_UTCI } from './public/lib/thermal.js';
import { localWindFactor, isShaded, PED } from './public/lib/analysis.js';
import { fetchTransitAny, seoulBusWait, waitOptions, EST_WAIT } from './lib/transit.mjs';
import { loadSeoulShelters } from './lib/seoulshelters.mjs';
import { coldStressLevel } from './public/lib/utci.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(ROOT, '.env'));
const PORT = Number(process.env.PORT || 5173);
const UA = 'yangjiro-prototype/0.1 (winter walking navigation)';
const KEYS = {
  tmap: process.env.TMAP_APP_KEY || '',
  kakao: process.env.KAKAO_REST_KEY || '',
  kma: process.env.KMA_SERVICE_KEY || '',
  safety: process.env.SAFETY_KEY || '',
  seoul: process.env.SEOUL_OPEN_KEY || '',
};
const OVERPASS = (process.env.OVERPASS_URLS || 'https://overpass-api.de/api/interpreter,https://overpass.private.coffee/api/interpreter,https://maps.mail.ru/osm/tools/overpass/api/interpreter').split(',');
const OSRM_FOOT = process.env.OSRM_FOOT_URL || 'https://routing.openstreetmap.de/routed-foot/route/v1/foot';
const CACHE_DIR = path.join(ROOT, 'data', 'cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// ───────────── 공통 fetch ─────────────
async function fetchJson(url, opts = {}, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
    const text = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
    try { return JSON.parse(text); }
    catch { throw new Error('JSON이 아닌 응답: ' + text.replace(/\s+/g, ' ').slice(0, 200)); }
  } finally { clearTimeout(t); }
}

// 메모리 캐시: 오래 안 쓴 것부터 지움 (무료 서버 메모리 512MB 안에서 돌도록)
// 그래프·건물 격자(BIG)는 실제 바이트 크기 합계로 상한 — 크기가 제각각이고, 그래프 안 바람·그늘 캐시는 쓰면서 커짐
// 나머지(응답 JSON 등)는 개수 상한
const BIG = /^(graph|idx|tgraph|tidx|elevgrid):/;
const BIG_BUDGET = Number(process.env.CACHE_MB || 140) * 1048576;
const LIGHT_MAX = 400;
// 타입 배열·숫자 배열·Map 안의 타입 배열 바이트 합 (깊이 3까지)
function bytesOf(v, depth = 0) {
  if (!v || depth > 3) return 0;
  if (ArrayBuffer.isView(v)) return v.byteLength;
  if (Array.isArray(v)) return v.length && typeof v[0] === 'number' ? v.length * 8 : v.slice(0, 2000).reduce((a, x) => a + bytesOf(x, depth + 1), 0) * Math.max(1, v.length / 2000);
  if (v instanceof Map) { let b = 0; for (const x of v.values()) b += bytesOf(x, depth + 1); return b; }
  if (typeof v === 'object') { let b = 0; for (const k in v) b += bytesOf(v[k], depth + 1); return b; }
  return 0;
}
const memo = new Map();
function memoTrim() {
  let big = 0, light = 0;
  const sizes = new Map();
  for (const [k, e] of memo) { if (BIG.test(k)) { const b = bytesOf(e.v); sizes.set(k, b); big += b; } else light++; }
  // 가장 최근 것 하나는 남김 (지금 쓰는 중)
  const last = [...memo.keys()].pop();
  for (const k of memo.keys()) {
    if (big <= BIG_BUDGET && light <= LIGHT_MAX) break;
    if (k === last) continue;
    if (BIG.test(k)) { if (big > BIG_BUDGET) { big -= sizes.get(k); memo.delete(k); } }
    else if (light > LIGHT_MAX) { light--; memo.delete(k); }
  }
}
function memoPut(key, entry) {
  memo.delete(key); memo.set(key, entry); // Map 순서 = 최근 사용 순
  memoTrim();
}
// 그래프 안의 바람·그늘 캐시가 검색 중에 커지므로 검색이 끝날 때도 정리
export const trimCaches = memoTrim;
async function cached(key, ttlMs, fn) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.t < ttlMs) { memo.delete(key); memo.set(key, hit); return hit.v; }
  if (hit) memo.delete(key); // 만료
  const v = await fn();
  memoPut(key, { t: Date.now(), v });
  return v;
}

// ───────────── 서울 전용 ─────────────
const SEOUL = { south: 37.413, west: 126.734, north: 37.715, east: 127.270 };
const inSeoul = ([lat, lng]) => lat >= SEOUL.south && lat <= SEOUL.north && lng >= SEOUL.west && lng <= SEOUL.east;

// ───────────── 장소 검색 (서울 안만) ─────────────
async function geocode(q) {
  let list;
  if (KEYS.kakao) {
    const rect = `${SEOUL.west},${SEOUL.south},${SEOUL.east},${SEOUL.north}`;
    const j = await fetchJson(`https://dapi.kakao.com/v2/local/search/keyword.json?size=10&rect=${rect}&query=${encodeURIComponent(q)}`, { headers: { Authorization: `KakaoAK ${KEYS.kakao}` } });
    list = j.documents.map((d) => ({ name: d.place_name, address: d.road_address_name || d.address_name, category: d.category_group_name || '', lat: +d.y, lng: +d.x, source: 'kakao' }));
  } else {
    const vb = `${SEOUL.west},${SEOUL.north},${SEOUL.east},${SEOUL.south}`;
    const j = await fetchJson(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=10&countrycodes=kr&accept-language=ko&viewbox=${vb}&bounded=1&q=${encodeURIComponent(q)}`);
    list = j.map((d) => ({ name: d.name || d.display_name.split(',')[0], address: d.display_name, lat: +d.lat, lng: +d.lon, source: 'nominatim' }));
  }
  return list.filter((p) => inSeoul([p.lat, p.lng])).slice(0, 8);
}

// ───────────── 날씨 ─────────────
function kstParts(date) {
  const k = new Date(date.getTime() + 9 * 3600000);
  return { ymd: k.toISOString().slice(0, 10), hour: k.getUTCHours(), iso: k.toISOString().slice(0, 13) + ':00' };
}

const lastOm = new Map(); // 날씨 서버가 실패할 때 쓸 마지막 예보
async function getWeather(lat, lng, when) {
  // 날씨 모델 격자(수 km)보다 촘촘히 물을 필요가 없어 약 10km 단위로 묶어 캐시 공유 (서울 전체가 몇 칸)
  lat = Math.round(lat * 10) / 10; lng = Math.round(lng * 10) / 10;
  const key = `wx:${lat},${lng}`;
  let om;
  try {
    om = await cached(key, 30 * 60000, () => fetchJson(
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
      '&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,cloud_cover,precipitation,snowfall,snow_depth,shortwave_radiation,direct_normal_irradiance,diffuse_radiation' +
      '&past_days=3&forecast_days=2&wind_speed_unit=ms&timezone=Asia%2FSeoul'));
    lastOm.set(key, om);
  } catch (e) {
    // Open-Meteo 한도 초과·장애: 마지막으로 받은 예보(최대 이틀 치) → 없으면 기상청 실황만으로
    om = lastOm.get(key) || [...lastOm.values()][0];
    if (!om) {
      if (!KEYS.kma) throw e;
      const k = await kmaNow(lat, lng);
      return { time: kstParts(when).iso, cloudCover: 50, rad: null, recentPrecipMm: 0, recentSnowCm: 0, snowDepthCm: 0, minTemp24h: k.temp, ...k,
        source: '기상청 초단기실황 (예보 서버 응답 없음: 일사·적설 이력 추정)' };
    }
    console.warn('[날씨] Open-Meteo 실패, 저장된 예보 사용:', e.message.slice(0, 80));
  }
  const H = om.hourly;
  const target = kstParts(when).iso;
  let i = H.time.indexOf(target);
  if (i < 0) i = H.time.findIndex((t) => t > target) - 1;
  if (i < 0) i = H.time.length - 1;
  const back = (n) => [...Array(n).keys()].map((k) => i - k).filter((k) => k >= 0);
  const wx = {
    time: H.time[i],
    temp: H.temperature_2m[i],
    windMs: H.wind_speed_10m[i],
    windDir: H.wind_direction_10m[i],
    cloudCover: H.cloud_cover[i],
    rh: H.relative_humidity_2m[i],
    // Open-Meteo 일사량은 '직전 1시간 평균' → i시~i+1시 사이 시각에는 i+1 값을 씀
    rad: (() => { const r = Math.min(i + 1, H.time.length - 1); return { ghi: H.shortwave_radiation[r] ?? 0, dni: H.direct_normal_irradiance[r] ?? 0, dhi: H.diffuse_radiation[r] ?? 0 }; })(),
    recentPrecipMm: +back(72).reduce((a, k) => a + (H.precipitation[k] || 0), 0).toFixed(1),
    recentSnowCm: +back(72).reduce((a, k) => a + (H.snowfall[k] || 0), 0).toFixed(1),
    snowDepthCm: +(((H.snow_depth[i] || 0) * 100).toFixed(1)),
    minTemp24h: Math.min(...back(24).map((k) => H.temperature_2m[k])),
    source: 'Open-Meteo',
  };

  // 지금 시각이면 기상청 초단기실황으로 덮어쓰기 (키가 있을 때)
  if (KEYS.kma && Math.abs(when - Date.now()) < 90 * 60000) {
    try {
      const k = await kmaNow(lat, lng);
      Object.assign(wx, k, { source: '기상청 초단기실황 + Open-Meteo(강수 이력·운량)' });
    } catch (e) { wx.kmaError = String(e.message || e); }
  }
  return wx;
}

async function kmaNow(lat, lng) {
  const { nx, ny } = toKmaGrid(lat, lng);
  const base = new Date(Date.now() - 40 * 60000); // 매시 40분 이후 제공
  const p = kstParts(base);
  const base_date = p.ymd.replaceAll('-', '');
  const base_time = String(p.hour).padStart(2, '0') + '00';
  const key = KEYS.kma.includes('%') ? KEYS.kma : encodeURIComponent(KEYS.kma);
  const url = `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getUltraSrtNcst?serviceKey=${key}` +
    `&pageNo=1&numOfRows=20&dataType=JSON&base_date=${base_date}&base_time=${base_time}&nx=${nx}&ny=${ny}`;
  const j = await cached(`kma:${nx},${ny},${base_date}${base_time}`, 10 * 60000, () => fetchJson(url));
  const items = j?.response?.body?.items?.item;
  if (!items) throw new Error(j?.response?.header?.resultMsg || 'KMA 응답 없음');
  const v = Object.fromEntries(items.map((it) => [it.category, Number(it.obsrValue)]));
  return { temp: v.T1H, windMs: v.WSD, windDir: v.VEC, ...(Number.isFinite(v.REH) ? { rh: v.REH } : {}), time:`${p.ymd}T${base_time.slice(0, 2)}:00 (기상청 ${nx},${ny})` };
}

// ───────────── 도보 경로 ─────────────
async function osrmRoutes(points, alternatives) {
  const coords = points.map(([la, ln]) => `${ln.toFixed(6)},${la.toFixed(6)}`).join(';');
  const url = `${OSRM_FOOT}/${coords}?overview=full&geometries=geojson${alternatives ? '&alternatives=3' : ''}`;
  const j = await cached('osrm:' + url, 3600000, () => fetchJson(url, {}, 25000));
  if (j.code !== 'Ok') throw new Error('OSRM: ' + j.code);
  return j.routes.map((r) => ({ coords: r.geometry.coordinates.map(([ln, la]) => [la, ln]), distance: r.distance, duration: r.duration }));
}

async function tmapRoute(points, searchOption = '0') {
  const [s, e] = [points[0], points[points.length - 1]];
  const vias = points.slice(1, -1);
  const body = {
    startX: s[1], startY: s[0], endX: e[1], endY: e[0], startName: '출발', endName: '도착',
    reqCoordType: 'WGS84GEO', resCoordType: 'WGS84GEO', searchOption,
    ...(vias.length ? { passList: vias.map(([la, ln]) => `${ln},${la}`).join('_') } : {}),
  };
  const j = await cached('tmap:' + JSON.stringify(body), 3600000, () => fetchJson('https://apis.openapi.sk.com/tmap/routes/pedestrian?version=1&format=json', {
    method: 'POST', headers: { appKey: KEYS.tmap, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
  }));
  const coords = [];
  for (const f of j.features) if (f.geometry.type === 'LineString') for (const [ln, la] of f.geometry.coordinates) {
    const last = coords[coords.length - 1];
    if (!last || last[0] !== la || last[1] !== ln) coords.push([la, ln]);
  }
  const p = j.features[0].properties;
  return [{ coords, distance: p.totalDistance, duration: p.totalTime }];
}

async function walkRoutes(points, { alternatives = false } = {}) {
  if (KEYS.tmap) {
    if (!alternatives) return tmapRoute(points);
    const opts = ['0', '10', '30'];
    const rs = await Promise.allSettled(opts.map((o) => tmapRoute(points, o)));
    const ok = rs.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    if (!ok.length) throw new Error('TMAP: ' + rs[0].reason?.message);
    return ok;
  }
  return osrmRoutes(points, alternatives);
}

// ───────────── OSM 공간 데이터 (건물·지하통로·온기 스팟) ─────────────
async function osmFeatures(bbox) {
  // ① 서울 사전 구축 데이터가 있으면 그걸 사용 (수십 ms, 공개 서버 의존 없음)
  if (seoulReady(bbox)) return seoulFeatures(bbox);
  // ② 없으면 공개 Overpass 서버 (비상용)
  const [s, w, n, e] = bbox.map((v) => +v.toFixed(4));
  const key = `osm3_${s}_${w}_${n}_${e}`; // v3: 보행 도로망(인도 분리 차도 제외·간선 표시) 포함
  const file = path.join(CACHE_DIR, key + '.json');
  if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < 7 * 86400000) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const b = `${s},${w},${n},${e}`;
  const q = `[out:json][timeout:50];(
    way["building"]["building"!="roof"](${b});
    way["highway"~"^(footway|pedestrian|path|steps|corridor|living_street|residential|service|unclassified|tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|trunk|trunk_link|track)$"]["foot"!~"^(no|private)$"]["access"!~"^(no|private)$"](${b});
    node["railway"="subway_entrance"](${b});
    node["shop"="convenience"]["opening_hours"="24/7"](${b});
    node["amenity"="shelter"](${b});
    node["highway"="bus_stop"]["shelter"="yes"](${b});
    way["shop"="mall"](${b});
  );out tags geom;`;
  // 공개 미러들은 자주 과부하 → 모든 미러에 동시에 요청하고 가장 먼저 성공한 응답을 사용
  // 전체 45초 안에 끝나지 않으면 포기하고 대체 경로 방식으로 (사용자를 오래 기다리게 하지 않음)
  const deadline = Date.now() + 45000;
  const tryMirror = async (url) => {
    for (let attempt = 0; ; attempt++) {
      const left = deadline - Date.now();
      if (left < 3000) throw new Error('시간 초과');
      const t0 = Date.now();
      try {
        const j = await fetchJson(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(q) }, left);
        if (!Array.isArray(j.elements)) throw new Error('잘못된 응답');
        return j;
      } catch (err) {
        // 바로 거절(과부하 502 등)된 경우에만 잠깐 쉬고 재시도
        if (attempt >= 2 || Date.now() - t0 > 8000) throw err;
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  };
  if (!osmInflight.has(key)) {
    osmInflight.set(key, Promise.any(OVERPASS.map(tryMirror)).then((j) => {
      const out = parseOsm(j.elements);
      fs.writeFileSync(file, JSON.stringify(out));
      return out;
    }).finally(() => osmInflight.delete(key)));
  }
  try { return await osmInflight.get(key); }
  catch (e) { throw new Error('모든 Overpass 미러 실패: ' + (e.errors || [e]).map((x) => x.message).join(' / ')); }
}
const osmInflight = new Map();

// Overpass 응답 → 따뜨시 데이터 (규칙은 lib/osmfeatures.mjs, 서울 사전 구축과 동일)
function parseOsm(elements) {
  const buildings = [], indoorWays = [], spots = [], ways = [];
  for (const el of elements) {
    const t = el.tags || {};
    if (el.type === 'way' && el.geometry && isBuilding(t)) {
      buildings.push({ ring: el.geometry.map((g) => [g.lat, g.lon]), height: +buildingHeight(t).toFixed(1) });
      continue;
    }
    if (el.type === 'way' && el.geometry && t.highway) {
      const wk = walkWay(t);
      if (!wk) continue;
      const pts = el.geometry.map((g) => [g.lat, g.lon]);
      if (wk.indoor) indoorWays.push(pts);
      if (!wk.skipNetwork) ways.push({ pts, ...wk });
      continue;
    }
    if (el.type === 'way' && t.shop === 'mall' && el.geometry) {
      const la = el.geometry.reduce((a, g) => a + g.lat, 0) / el.geometry.length;
      const ln = el.geometry.reduce((a, g) => a + g.lon, 0) / el.geometry.length;
      spots.push({ kind: 'mall', name: t.name || '쇼핑몰', lat: la, lng: ln, hours: t.opening_hours });
      continue;
    }
    if (el.type === 'node') {
      const kind = spotKind(t);
      if (kind) spots.push({ kind, name: spotName(kind, t), lat: el.lat, lng: el.lon, hours: t.opening_hours });
    }
  }
  return { buildings, indoorWays, spots, ways };
}

function userShelters() {
  const f = path.join(ROOT, 'data', 'shelters.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')).map((s) => ({ kind: s.type === '한파쉼터' ? 'coldShelter' : s.type === '스마트쉼터' ? 'smartShelter' : 'heated', ...s })); }
  catch { return []; }
}

// ───────────── 전국 한파쉼터 (재난안전데이터 공유플랫폼 DSSP-IF-10804) ─────────────
async function coldShelters(bbox) {
  if (!KEYS.safety) return [];
  const [s, w, n, e] = bbox.map((v) => +v.toFixed(3));
  return cached(`cold:${s},${w},${n},${e}`, 6 * 3600000, async () => {
    const out = [];
    for (let page = 1; page <= 5; page++) {
      const url = `https://www.safetydata.go.kr/V2/api/DSSP-IF-10804?serviceKey=${encodeURIComponent(KEYS.safety)}` +
        `&returnType=json&numOfRows=1000&pageNo=${page}&startLat=${s}&endLat=${n}&startLot=${w}&endLot=${e}`;
      const j = await fetchJson(url, {}, 20000);
      const code = j?.header?.resultCode;
      if (code && !['00', '0', 'INFO-0'].includes(String(code))) {
        if (/NODATA|NO_DATA|데이터가 없/i.test(j.header.resultMsg || '') || String(code) === '03') break;
        throw new Error(`한파쉼터 API: ${j.header.resultMsg || code}`);
      }
      const rows = Array.isArray(j.body) ? j.body : j.body?.items?.item || j.body?.items || j.body?.data || [];
      for (const r of rows) {
        const lat = Number(r.LAT), lng = Number(r.LOT);
        if (!(lat > 33 && lng > 124)) continue;
        out.push({
          kind: 'coldShelter', name: r.REARE_NM || '한파쉼터', lat, lng,
          address: r.RONA_DADDR || r.DADDR, facility: [r.FCLT_TYPE, r.FCLTY_SCLAS].filter(Boolean).join(' · '),
          capacity: r.UTZTN_PSBLTY_TNOP,
          week: { wkdy: [r.WKDY_OPER_BGNG_HR, r.WKDY_OPER_END_HR], sat: [r.STDY_OPER_BGNG_HR, r.STDY_OPER_END_HR], sun: [r.SNDY_OPER_BGNG_HR, r.SNDY_OPER_END_HR] },
          note: r.RMRK, source: '행정안전부 한파쉼터',
        });
      }
      if (rows.length < 1000) break;
    }
    return out;
  });
}

// ───────────── "지금 운영 중" 판정 ─────────────
function toMin(v) {
  if (v === undefined || v === null || v === '') return null;
  const d = String(v).replace(/[^0-9]/g, '');
  if (!d) return null;
  const hhmm = d.length <= 2 ? d.padStart(2, '0') + '00' : d.slice(0, 4).padStart(4, '0');
  const m = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2, 4));
  return m <= 24 * 60 ? m : null;
}
function inRange(b, e, now) {
  if (b === null || e === null) return null;
  if (b === e) return b === 0 ? true : null;      // 0000~0000 → 24시간으로 간주
  return b < e ? now >= b && now < e : now >= b || now < e; // 자정 넘김
}
function openStatus(spot, when) {
  const k = new Date(when.getTime() + 9 * 3600000);
  const now = k.getUTCHours() * 60 + k.getUTCMinutes();
  const dow = k.getUTCDay();
  if (spot.week) {
    const day = (dow === 0 ? spot.week.sun : dow === 6 ? spot.week.sat : spot.week.wkdy) || [];
    if (day[0] === 'closed') return { open: false, today: '오늘 휴무' };
    const [b, e] = day;
    const st = inRange(toMin(b), toMin(e), now);
    const hm = (v) => { const m = toMin(v); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
    const today = toMin(b) !== null && toMin(e) !== null ? `${hm(b)}~${hm(e)}` : '오늘 운영 정보 없음';
    return { open: st, today };
  }
  const h = String(spot.hours || '');
  if (/24\/7|24시간|연중무휴 ?24/.test(h)) return { open: true, today: '24시간' };
  const m = h.match(/(\d{1,2}:?\d{2})\s*[-~]\s*(\d{1,2}:?\d{2})/);
  if (m) return { open: inRange(toMin(m[1]), toMin(m[2]), now), today: `${m[1]}~${m[2]}` };
  return { open: null, today: h || '운영 정보 없음' };
}
const withStatus = (spots, when) => spots.map((s) => ({ ...s, ...openStatus(s, when) }));

// 서울시 한파쉼터·기후동행쉼터 (서울 열린데이터광장, 하루 캐시). 키가 없으면 사용 안 함
let seoulShelterList = [], seoulShelterAt = 0, seoulShelterErr = null;
async function seoulShelters() {
  if (!KEYS.seoul) return [];
  if (Date.now() - seoulShelterAt < 6 * 3600000) return seoulShelterList;
  try { seoulShelterList = await loadSeoulShelters(fetchJson, KEYS.seoul); seoulShelterErr = null; }
  catch (e) { seoulShelterErr = e.message; console.warn('[서울 쉼터]', e.message); }
  seoulShelterAt = Date.now();
  return seoulShelterList;
}
const inBox = (b) => (s) => s.lat >= b[0] && s.lat <= b[2] && s.lng >= b[1] && s.lng <= b[3];
// 범위 안의 모든 '따뜻한 곳': OSM(편의점·출입구·쉘터) + 사용자 파일(온열의자·스마트쉼터) + 서울시 쉼터 + 전국 한파쉼터
async function warmPlaces(bbox, osmSpots = [], nationalCold = []) {
  const seoul = (await seoulShelters()).filter(inBox(bbox));
  return [...osmSpots, ...userShelters().filter(inBox(bbox)), ...seoul, ...nationalCold];
}

// ───────────── 고도 → 경사 ─────────────
// 경사: 길찾기 범위를 10×10 격자로 나눠 고도를 '한 번에' 받고(다른 요청과 동시에), 격자 기울기로 경사를 구함
// (Open-Meteo 고도 데이터 해상도가 약 90m라 경로별로 촘촘히 묻는 것과 정확도 차이가 거의 없음)
async function slopeGrid(bbox, proj) {
  const N = 10;
  const [s, w, n, e] = bbox.map((v) => +v.toFixed(4));
  const lats = [], lngs = [];
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) { lats.push((s + ((n - s) * i) / (N - 1)).toFixed(5)); lngs.push((w + ((e - w) * j) / (N - 1)).toFixed(5)); }
  const j = await cached(`elevgrid:${s},${w},${n},${e}`, 7 * 86400000, () =>
    fetchJson(`https://api.open-meteo.com/v1/elevation?latitude=${lats.join(',')}&longitude=${lngs.join(',')}`, {}, 15000));
  const z = (i, k) => j.elevation[i * N + k];
  const cellY = ((n - s) * 110540) / (N - 1), cellX = ((e - w) * Math.cos(((s + n) / 2) * Math.PI / 180) * 111320) / (N - 1);
  return (x, y) => {
    const [la, ln] = proj.toLatLng(x, y);
    const i = Math.min(N - 2, Math.max(0, Math.floor(((la - s) / (n - s)) * (N - 1))));
    const k = Math.min(N - 2, Math.max(0, Math.floor(((ln - w) / (e - w)) * (N - 1))));
    const dzdy = (z(i + 1, k) + z(i + 1, k + 1) - z(i, k) - z(i, k + 1)) / (2 * cellY);
    const dzdx = (z(i, k + 1) + z(i + 1, k + 1) - z(i, k) - z(i + 1, k)) / (2 * cellX);
    return Math.hypot(dzdx, dzdy);
  };
}

// ───────────── 후보 경로 생성 ─────────────
function sameRoute(a, b) {
  if (Math.abs(a.distance - b.distance) / Math.max(a.distance, 1) > 0.04) return false;
  for (const f of [0.25, 0.5, 0.75]) {
    const pa = a.coords[Math.floor(f * (a.coords.length - 1))], pb = b.coords[Math.floor(f * (b.coords.length - 1))];
    if (haversine(pa, pb) > 25) return false;
  }
  return true;
}

function viaCandidates(from, to, proj, osm) {
  const [ox, oy] = proj.toXY(...from), [dx, dy] = proj.toXY(...to);
  const L = Math.hypot(dx - ox, dy - oy);
  const nx = -(dy - oy) / L, ny = (dx - ox) / L;
  const off = Math.max(120, L * 0.18);
  const mx = (ox + dx) / 2, my = (oy + dy) / 2;
  const cands = [
    { label: '우회-좌', via: [proj.toLatLng(mx + nx * off, my + ny * off)] },
    { label: '우회-우', via: [proj.toLatLng(mx - nx * off, my - ny * off)] },
  ];
  // 지하/실내 통로를 경유하는 후보 (출발-도착 사이 타원 안, 길이 긴 순)
  const ux = (dx - ox) / L, uy = (dy - oy) / L;
  const scored = (osm?.indoorWays || []).map((w) => {
    const p = w.map(([la, ln]) => proj.toXY(la, ln));
    const len = p.slice(1).reduce((a, q, i) => a + Math.hypot(q[0] - p[i][0], q[1] - p[i][1]), 0);
    const inEllipse = p.every(([x, y]) => Math.hypot(x - ox, y - oy) + Math.hypot(x - dx, y - dy) < L * 1.35);
    const ordered = [...p].sort((a, b) => (a[0] - ox) * ux + (a[1] - oy) * uy - ((b[0] - ox) * ux + (b[1] - oy) * uy));
    return { len, inEllipse, a: ordered[0], b: ordered[ordered.length - 1] };
  }).filter((w) => w.inEllipse && w.len > 40).sort((a, b) => b.len - a.len).slice(0, 2);
  for (const w of scored) cands.push({ label: '실내 경유', via: [proj.toLatLng(...w.a), proj.toLatLng(...w.b)] });
  return cands;
}

// ───────────── 메인: 따뜻한 길 계획 ─────────────
// 일사량: 관측값(Open-Meteo)이 있으면 그대로, 없으면(시뮬레이션 등) 태양 고도·운량으로 추정
function radiationFor(wx, sun) {
  if (sun.altitude <= 0) return { ghi: 0, dni: 0, dhi: 0 };
  if (wx.rad && wx.rad.ghi > 0) return wx.rad;
  return estimateRadiation(sun.altitude, wx.cloudCover ?? 50);
}
// 날씨 카드용: 트인 길 기준 체감온도(UTCI) — 양지 / 그늘
function feelSummary(wx, sun, rad) {
  const base = { ta: wx.temp, rh: wx.rh ?? 60, windMs10: wx.windMs, localFactor: 1, altDeg: sun.altitude, rad, skyView: 0.8 };
  const shade = feelTemp({ ...base, sunFrac: 0 });
  const sunny = sun.altitude > 0 ? feelTemp({ ...base, sunFrac: 1 }) : shade;
  return { shade: +shade.toFixed(1), sun: +sunny.toFixed(1), level: coldStressLevel(shade).label, daylight: sun.altitude > 0 };
}

// 데모·테스트용 가상 날씨 (실제 날씨가 따뜻할 때 겨울 동작을 확인)
const SIMS = {
  // rad: null → 태양 고도와 운량으로 일사량을 추정 (실제 일사 관측과 섞이지 않게)
  coldwave: { name: '한파', temp: -8, windMs: 7, windDir: 315, cloudCover: 10, rh: 45, rad: null, minTemp24h: -11, recentPrecipMm: 0, recentSnowCm: 0, snowDepthCm: 0 },
  snow: { name: '눈 온 다음 날', temp: -3, windMs: 4, windDir: 300, cloudCover: 20, rh: 70, rad: null, minTemp24h: -7, recentPrecipMm: 6, recentSnowCm: 5, snowDepthCm: 3 },
};

// ───────────── 대중교통 평가: 걷기 + 기다리기 + 탑승 ─────────────
let busRealtimeOffUntil = 0; // 버스 도착 API가 거부(미승인 등)되면 10분간 호출 중단
const bboxOf = (coords, padDeg = 0.0015) => {
  let s = 90, n = -90, w = 180, e = -180;
  for (const [la, ln] of coords) { s = Math.min(s, la); n = Math.max(n, la); w = Math.min(w, ln); e = Math.max(e, ln); }
  return [s - padDeg, w - padDeg * 1.25, n + padDeg, e + padDeg * 1.25];
};
const shortRoute = (l) => (l.mode === 'BUS' ? l.route : l.route.replace(/^수도권/, '').replace(/\(급행\)$/, ' 급행'));

// 대중교통 분석용 지도: 서울 사전 구축 타일만 (경기도 정류장 등 범위 밖이면 세부 분석 생략 — 외부 서버를 기다리면 수십 초씩 걸림)
const osmLocal = async (bb) => (seoulReady(bb) ? seoulFeatures(bb) : null);
async function evaluateTransit(itins, { wx, when, isNow, sunsToday, maxDetour, coldShelterList }) {
  const sunAtAbs = (min, lat, lng) => sunPosition(new Date(when.getTime() + min * 60000), lat, lng);
  const out = [];
  for (const it of itins) {
    let t = 0, coldTotal = 0, coldMin = 0;
    const segs = [];
    for (const l of it.legs) {
      if (l.mode === 'WALK') {
        if (l.indoor || l.sec < 5) {
          segs.push({ type: 'walk', indoor: !!l.indoor, sec: l.sec, dist: l.dist, coords: l.coords, cold: 0, samples: [] });
          t += l.sec; continue;
        }
        const t0 = t / 60;
        const ends = [l.coords[0], l.coords.at(-1)];
        const mid = [(ends[0][0] + ends[1][0]) / 2, (ends[0][1] + ends[1][1]) / 2];
        const bb = bboxOf(l.approx ? ends : l.coords, l.approx ? 0.003 : 0.0015);
        const bKey = bb.map((v) => v.toFixed(4)).join(',');
        const feats = await osmLocal(bb).catch(() => null);
        const pj = makeProjector(mid[0], mid[1]);
        const idx = feats ? await cached(`tidx:${bKey}`, 30 * 60000, async () => buildBuildingIndex(feats.buildings, pj)) : null;
        const ctx = {
          index: idx, proj: pj, weather: wx, sun: sunAtAbs(t0, ...mid), rad: radiationFor(wx, sunAtAbs(t0, ...mid)),
          sunAt: (m) => sunAtAbs(t0 + m, ...mid), radAt: (s) => radiationFor(wx, s), sunsToday,
          indoorSegments: feats ? makeIndoorSegments(feats.indoorWays, pj) : [],
        };
        let route = { coords: l.coords, duration: Math.max(l.sec, 1), distance: l.dist }, a = null;
        // 카카오는 정류장까지 걷는 길을 안 줌 → 도보와 같은 그래프로 '빠른 길'과 '덜 추운 길'을 만들어 덜 추운 쪽 사용
        if (l.approx && feats?.ways?.length) {
          try {
            const g = await cached(`tgraph:${bKey}`, 30 * 60000, async () => buildGraph(feats.ways, pj, []));
            const res = warmRoutes(g, pj, ends[0], ends[1], { index: idx, weather: wx, sunAt: ctx.sunAt, radAt: ctx.radAt }, maxDetour);
            const tried = res.candidates.slice(0, 2).map((r) => ({ r, a: analyzeRoute(r, ctx) }));
            const best = tried.reduce((x, y) => (y.a.stats.coldScore < x.a.stats.coldScore - 0.5 ? y : x));
            route = best.r; a = best.a;
          } catch (e) { console.warn('[대중교통 걷기]', e.message); }
        }
        a ||= analyzeRoute(route, ctx);
        const sec = Math.round(route.duration), dist = Math.round(route.distance);
        coldTotal += a.stats.coldScore; coldMin += a.stats.coldMinutes;
        segs.push({ type: 'walk', sec, dist, coords: route.coords, cold: a.stats.coldScore, coldMinutes: a.stats.coldMinutes, samples: a.samples, avgFeel: a.stats.avgFeel });
        t += sec;
        continue;
      }
      // ── 기다리기 (탑승 정류장·역)
      const stop = l.start;
      let waitSec = EST_WAIT[l.mode] ?? 300, source = 'estimate', arrivalMsg = null, route = shortRoute(l);
      if (l.mode === 'BUS' && isNow && KEYS.kma && Date.now() > busRealtimeOffUntil) {
        // 같은 구간을 가는 노선이 여럿이면(카카오) 가장 먼저 오는 버스 기준 (최대 3개 노선 조회)
        for (const no of (l.alts?.length ? l.alts : [l.route]).slice(0, 3)) {
          try {
            const rt = await seoulBusWait(fetchJson, KEYS.kma, stop, no, l.nextStop);
            if (!rt) continue;
            // 내가 정류장에 도착하는 시점(t) 기준으로 남은 대기. 이미 지나가면 다음 버스
            let w = rt.sec - t;
            if (w < 30 && rt.next != null) w = rt.next - t;
            if (w >= 0 && (source !== 'realtime' || w < waitSec)) { waitSec = w; source = 'realtime'; arrivalMsg = rt.msg; route = no; }
          } catch (e) { if (/40[13]/.test(e.message)) { busRealtimeOffUntil = Date.now() + 10 * 60000; break; } }
        }
      }
      const seg = { type: 'wait', mode: l.mode, route, alts: l.alts, nextStop: l.nextStop, stop, waitSec, source, arrivalMsg, cold: 0,
        arriveAt: new Date(when.getTime() + (t + waitSec) * 1000).toISOString() }; // 버스·열차가 오는 시각
      if (l.mode === 'BUS') {
        const feats = await osmLocal(bboxOf([[stop.lat, stop.lng]], 0.0012)).catch(() => null);
        const stopBox = bboxOf([[stop.lat, stop.lng]], 0.0012);
        const spots = withStatus(await warmPlaces(stopBox, feats?.spots || [], coldShelterList), new Date(when.getTime() + t * 1000));
        const { shelter, indoor } = waitOptions(stop, spots);
        const pj = makeProjector(stop.lat, stop.lng);
        const idx = feats ? buildBuildingIndex(feats.buildings, pj) : null;
        const sun = sunAtAbs(t / 60, stop.lat, stop.lng), rad = radiationFor(wx, sun);
        const w = localWindFactor(idx, 0, 0, 0, wx.windDir);
        const sh = isShaded(idx, 0, 0, sun);
        // 쉘터(바람막이)가 있으면 바람 절반, 서서 기다리기보다 덜 추움
        const u = feelTemp({ ta: wx.temp, rh: wx.rh, windMs10: wx.windMs, localFactor: (w.factor / PED) * (shelter?.kind === 'smartShelter' ? 0.2 : shelter ? 0.5 : 1),
          altDeg: sun.altitude, rad, sunFrac: sh === false ? 1 : sh === true ? 0 : 0.5, skyView: shelter ? 0.5 : 0.8 });
        const activity = ['heated', 'smartShelter'].includes(shelter?.kind) ? 'heatedSeat' : shelter ? 'shelter' : 'stand';
        let outdoorSec = waitSec;
        // 근처 실내에서 기다리다 도착 직전에 나가기 (대기 3분 이상일 때)
        if (shelter?.kind === 'smartShelter') {
          // 정류장에 난방되는 스마트쉼터가 있으면 다른 곳으로 갈 필요 없이 그 안에서 대기
          seg.advice = { inShelter: true, place: '정류장 스마트쉼터(난방)', kind: 'smartShelter', dist: Math.round(shelter.d), leadSec: 30 };
        } else if (indoor && waitSec >= 180) {
          const walkToStop = indoor.d / 1.15;
          outdoorSec = Math.min(waitSec, walkToStop + 60);
          seg.advice = { place: indoor.name, kind: indoor.kind, dist: Math.round(indoor.d), leaveBeforeMin: Math.ceil((walkToStop + 60) / 60), leadSec: Math.round(walkToStop + 60) };
        }
        seg.cold = coldScore(u, outdoorSec / 60, activity);
        // 비교용: 쉘터·실내 안내 없이 정류장에 그냥 서서 기다렸을 때
        const u0 = feelTemp({ ta: wx.temp, rh: wx.rh, windMs10: wx.windMs, localFactor: w.factor / PED,
          altDeg: sun.altitude, rad, sunFrac: sh === false ? 1 : sh === true ? 0 : 0.5, skyView: 0.8 });
        seg.coldNoAdvice = +coldScore(u0, waitSec / 60, 'stand').toFixed(1);
        seg.utci = +u.toFixed(1); seg.shelter = shelter ? { name: shelter.name, kind: shelter.kind } : null; seg.outdoorSec = Math.round(outdoorSec);
        coldTotal += seg.cold;
        if (u < COLD_MINUTE_UTCI) coldMin += outdoorSec / 60;
      }
      segs.push(seg);
      t += waitSec;
      // ── 탑승 (차량 안: 추위 0)
      segs.push({ type: 'ride', mode: l.mode, route: l.mode === 'BUS' ? route : shortRoute(l), alts: l.alts, color: l.color, sec: l.sec, coords: l.coords, from: l.start.name, to: l.end.name, stops: l.stops });
      t += l.sec;
    }
    out.push({
      duration: Math.round(t), fare: it.fare, transfers: it.transfers, segs,
      coldScore: +coldTotal.toFixed(1), coldMinutes: +coldMin.toFixed(1),
      walkSec: segs.filter((s) => s.type === 'walk').reduce((a, s) => a + s.sec, 0),
      waitSec: segs.filter((s) => s.type === 'wait').reduce((a, s) => a + s.waitSec, 0),
      // 밖에 있는 시간: 바깥 걷기(지하·실내 구간 제외) + 버스 정류장에서 밖에 서 있는 시간
      outdoorSec: Math.round(segs.reduce((a, s) => a + (s.type === 'walk' ? (s.indoor ? 0 : s.sec * (s.samples?.length ? s.samples.filter((x) => !x.indoor).length / s.samples.length : 1)) : s.type === 'wait' && s.mode === 'BUS' ? (s.outdoorSec ?? s.waitSec) : 0), 0)),
      summary: segs.filter((s) => s.type === 'ride').map((s) => (s.mode === 'BUS' ? '버스 ' : '') + s.route).join(' → '),
    });
  }
  if (!out.length) return out;
  // 추천: 가장 빠른 대중교통 대비 우회 허용 범위 안에서 추위 점수가 가장 낮은 것
  const fast = out.reduce((a, b) => (b.duration < a.duration ? b : a));
  const ok = out.filter((r) => r.duration <= fast.duration * (1 + maxDetour));
  const warm = ok.reduce((a, b) => (b.coldScore < a.coldScore ? b : a));
  for (const r of out) {
    r.fastest = r === fast; r.recommended = r === warm;
    r.label = r === warm ? (r === fast ? '빠르고 덜 추운 대중교통' : '덜 추운 대중교통') : r === fast ? '빠른 대중교통' : '대중교통';
  }
  return [warm, ...out.filter((r) => r !== warm).sort((a, b) => a.duration - b.duration)].slice(0, 4);
}

async function plan({ from, to, when, warmth, sim, isNow }) {
  if (!inSeoul(from) || !inSeoul(to)) throw Object.assign(new Error('따뜨시는 서울 안에서만 길찾기를 지원합니다.'), { status: 400 });
  const dist = haversine(from, to);
  const walkOK = dist <= 6000;                       // 도보 경로는 6km 이내
  const transitOK = !!(KEYS.kakao || KEYS.tmap) && dist >= 600;      // 대중교통은 600m 이상
  if (!walkOK && !transitOK) throw Object.assign(new Error('도보 6km 이내 구간만 지원합니다.'), { status: 400 });
  const proj = makeProjector((from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
  const pad = Math.max(0.004, (dist / 111000) * 0.4);
  const bbox = [Math.min(from[0], to[0]) - pad, Math.min(from[1], to[1]) - pad * 1.25, Math.max(from[0], to[0]) + pad, Math.max(from[1], to[1]) + pad * 1.25];

  const warnings = [];
  const tStart = Date.now();
  const skip = Promise.resolve(null);
  const [weather, osmRes, baseRes, coldRes, slopeRes, transitRes] = await Promise.allSettled([
    getWeather((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, when),
    walkOK ? osmFeatures(bbox) : skip,
    walkOK ? walkRoutes([from, to], { alternatives: true }) : skip,
    walkOK ? coldShelters(bbox) : skip,
    walkOK ? slopeGrid(bbox, proj) : skip,
    transitOK ? cached(`transit:${from.map((v) => v.toFixed(4))}:${to.map((v) => v.toFixed(4))}:${Math.floor(when / 3600000)}`, 10 * 60000, () => fetchTransitAny(fetchJson, KEYS, from, to, when)) : skip,
  ]);
  const tFetched = Date.now();
  const slopeAt = slopeRes.status === 'fulfilled' ? slopeRes.value : null;
  if (coldRes.status === 'rejected') { console.warn('[한파쉼터]', coldRes.reason?.message); }
  if (weather.status === 'rejected') throw new Error('날씨 데이터를 가져오지 못했습니다: ' + weather.reason.message);
  if (SIMS[sim]) Object.assign(weather.value, SIMS[sim], { source: `시뮬레이션: ${SIMS[sim].name} (실제: ${weather.value.temp}°C)` });
  const osm = osmRes.status === 'fulfilled' ? osmRes.value : null;
  if (walkOK && !osm) console.warn('[overpass]', osmRes.reason?.message);
  if (walkOK && !osm) warnings.push('지도 데이터를 불러오지 못해 덜 추운 길을 직접 만들지 못하고, 기본 경로 중에서 골랐습니다. 잠시 후 다시 시도하세요.');
  if (transitOK && transitRes.status === 'rejected') { console.warn('[transit]', transitRes.reason?.message); { const m = transitRes.reason?.message || ''; warnings.push(/^(TMAP|카카오)/.test(m) ? m : '대중교통 경로를 불러오지 못했습니다: ' + m); } }

  const bKey = bbox.map((v) => v.toFixed(4)).join(',');
  const index = osm ? await cached(`idx:${bKey}`, 30 * 60000, async () => buildBuildingIndex(osm.buildings, proj)) : null;
  const indoorSegments = osm ? makeIndoorSegments(osm.indoorWays, proj) : [];
  const wx = weather.value;
  const maxDetour = 0.1 + 0.4 * warmth; // 슬라이더: 빠른 길 대비 +10% ~ +50% 까지 돌아가도 됨
  const center = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
  // 출발 후 m분 뒤의 해 위치 (구간별 도착 시각 반영용)
  const sunAt = (m) => sunPosition(new Date(when.getTime() + m * 60000), ...center);
  const radAt = (s) => radiationFor(wx, s);

  // ① 그늘로 방식: 보행 도로망에서 추위 점수 기준으로 경로를 직접 생성
  let unique = null, mode = 'tmap', noBetter = false;
  if (osm?.ways?.length) {
    try {
      const t0 = Date.now();
      // OSM에 빠진 횡단보도·연결로는 TMAP 경로로 메움. 그래프(도로망 구조)는 날씨와 무관하게 기억
      const extra = baseRes.status === 'fulfilled' ? baseRes.value.map((r) => r.coords) : [];
      const g = await cached(`graph:${bKey}`, 30 * 60000, async () => buildGraph(osm.ways, proj, extra));
      const res = warmRoutes(g, proj, from, to, { index, weather: wx, sunAt, radAt }, maxDetour);
      unique = res.candidates; mode = 'graph';
      console.log(`[router] 노드 ${g.N} · 길 ${g.E} · 시각 구간 ${res.buckets} · 후보 ${unique.length}개 · ${Date.now() - t0}ms`);
    } catch (e) {
      console.warn('[router]', e.message);
      warnings.push('덜 추운 길 생성 실패(' + e.message + ') — 기본 경로 중에서 골랐습니다.');
    }
  }

  // ② 대체: TMAP 후보 경로 중에서 고르기
  if (!walkOK) unique = [];
  if (!unique) {
    if (baseRes.status === 'rejected' || !baseRes.value.length) throw new Error('도보 경로를 찾지 못했습니다: ' + (baseRes.reason?.message || '결과 없음'));
    const routes = baseRes.value.map((r, i) => ({ ...r, label: i === 0 ? '기본 경로' : `대안 ${i}` }));
    const vias = viaCandidates(from, to, proj, osm);
    const viaRes = await Promise.allSettled(vias.map((v) => walkRoutes([from, ...v.via, to])));
    viaRes.forEach((r, i) => { if (r.status === 'fulfilled' && r.value[0]) routes.push({ ...r.value[0], label: vias[i].label }); });
    const shortest = Math.min(...routes.map((r) => r.distance));
    unique = [];
    for (const r of routes) if (r.distance <= shortest * 1.6 && !unique.some((u) => sameRoute(u, r))) unique.push(r);
  }
  const sun = sunAt(0);
  const rad = radAt(sun);
  wx.feel = feelSummary(wx, sun, rad);
  const { ymd } = kstParts(when);
  const sunsToday = [9, 11, 13, 15].map((h) => sunPosition(new Date(`${ymd}T${String(h).padStart(2, '0')}:00:00+09:00`), ...center)).filter((s) => s.altitude > 3);

  const analyzed = await Promise.all(unique.map(async (r) => {
    const a = analyzeRoute(r, { index, proj, weather: weather.value, sun, rad, sunAt, radAt, sunsToday, indoorSegments, slopeAt });
    return { label: r.label, kind: r.kind, distance: Math.round(r.distance), duration: Math.round(r.duration), coords: r.coords, ...a, cost: +routeCost(r, a.stats, warmth).toFixed(2) };
  }));
  if (!analyzed.length) {
    // 도보 경로 없음 (6km 초과) → 대중교통만
  } else if (mode === 'graph') {
    // 최종 선택은 화면에 보이는 정밀 분석값(추위 점수) 기준 — 빠른 길보다 5% 이상 덜 추워야 제시
    const fast = analyzed.find((r) => r.kind === 'fast');
    const C = (r) => r.stats.coldScore;
    const better = analyzed.filter((r) => r !== fast && r.duration <= fast.duration * (1 + maxDetour) && C(r) <= C(fast) * 0.95 && C(fast) - C(r) >= 3);
    const pick = [];
    if (better.length) {
      const warm = better.reduce((b, r) => (C(r) < C(b) ? r : b));
      pick.push(Object.assign(warm, { kind: 'warm', label: '덜 추운 길' }));
      // 균형: 줄인 추위 대비 늘어난 시간이 가장 효율적인 중간안 (따뜻한 길보다 45초 이상 빠를 때만)
      const eff = (r) => (C(fast) - C(r)) / Math.max(30, r.duration - fast.duration);
      const mid = better.filter((r) => r !== warm && r.duration < warm.duration - 45).sort((a, b) => eff(b) - eff(a))[0];
      if (mid) pick.push(Object.assign(mid, { kind: 'balanced', label: '균형 잡힌 길' }));
    }
    pick.push(Object.assign(fast, { label: '빠른 길' }));
    noBetter = pick.length === 1;
    analyzed.splice(0, analyzed.length, ...pick);
    analyzed.forEach((r, i) => { r.recommended = i === 0; r.fastest = r.kind === 'fast'; });
  } else {
    analyzed.sort((a, b) => a.cost - b.cost);
    const fastest = analyzed.reduce((a, b) => (b.duration < a.duration ? b : a));
    analyzed.forEach((r, i) => { r.recommended = i === 0; r.fastest = r === fastest; });
  }

  // ③ 대중교통: 걷기·기다리기·탑승 전체의 추위 점수
  let transit = [];
  if (transitRes.status === 'fulfilled' && transitRes.value?.length) {
    transit = await evaluateTransit(transitRes.value, { wx, when, isNow, sunsToday, maxDetour, coldShelterList: coldRes.status === 'fulfilled' ? coldRes.value || [] : [] });
  }

  // ④ 도보·대중교통 통틀어 종합 추천: 가장 빠른 방법 대비 우회 허용(최소 +5분) 안에서 추위 점수가 가장 낮은 것
  const all = [
    ...analyzed.map((r, i) => ({ type: 'walk', i, duration: r.duration, cold: r.stats.coldScore })),
    ...transit.map((r, i) => ({ type: 'transit', i, duration: r.duration, cold: r.coldScore })),
  ];
  let overall = null;
  if (all.length) {
    const fastAll = Math.min(...all.map((a) => a.duration));
    const ok = all.filter((a) => a.duration <= Math.max(fastAll * (1 + maxDetour), fastAll + 300));
    const b = ok.reduce((x, y) => (y.cold < x.cold || (y.cold === x.cold && y.duration < x.duration) ? y : x));
    // 비교 기준: '그냥 빠른 길로 걸어가기' (도보가 없으면 가장 빠른 대중교통)
    const walkFast = analyzed.find((r) => r.fastest);
    const ref = walkFast ? { type: 'walk', cold: walkFast.stats.coldScore, duration: walkFast.duration } : all.reduce((x, y) => (y.duration < x.duration ? y : x));
    overall = {
      type: b.type, i: b.i, refType: ref.type,
      savePct: ref.cold > 0 ? Math.round((100 * (ref.cold - b.cold)) / ref.cold) : 0,
      deltaMin: Math.round((b.duration - ref.duration) / 60),
    };
  }

  // 경로 근처(60m) 온기 스팟
  memoTrim();
  if (process.env.MEM_DEBUG) {
    const rows = [...memo].filter(([k]) => BIG.test(k)).map(([k, e]) => k.split(':')[0] + ' ' + (bytesOf(e.v) / 1048576).toFixed(1));
    console.log(`[mem] rss ${(process.memoryUsage().rss / 1048576).toFixed(0)}MB · heap ${(process.memoryUsage().heapUsed / 1048576).toFixed(0)}MB · BIG ${rows.join(', ')}`);
  }
  console.log(`[plan] 데이터 수집 ${tFetched - tStart}ms · 경로·분석 ${Date.now() - tFetched}ms · 전체 ${Date.now() - tStart}ms`);
  const cold = coldRes.status === 'fulfilled' ? coldRes.value || [] : [];
  if (coldRes.status === 'rejected') warnings.push('한파쉼터 데이터를 불러오지 못했습니다: ' + coldRes.reason?.message);
  const allSpots = withStatus(await warmPlaces(bbox, osm?.spots || [], cold), when);
  const near = allSpots.filter((s) => analyzed.some((r) => r.samples.some((p) => haversine([p.lat, p.lng], [s.lat, s.lng]) < 80)));

  return {
    weather: weather.value,
    sun: { altitude: +sun.altitude.toFixed(1), azimuth: +sun.azimuth.toFixed(0) },
    routes: analyzed.slice(0, 4),
    transit, overall,
    mode, noBetter, maxDetourPct: Math.round(maxDetour * 100),
    spots: near,
    allSpots,
    buildingsAnalyzed: osm?.buildings.length || 0,
    indoorWays: osm?.indoorWays || [],
    warnings,
    providers: providers(),
  };
}

function providers() {
  return {
    routing: KEYS.tmap ? 'TMAP 보행자 경로' : 'OSRM(OpenStreetMap) 공개 서버',
    transit: KEYS.kakao ? '카카오 대중교통 경로' + (KEYS.tmap ? ' (실패 시 TMAP)' : '') : KEYS.tmap ? 'TMAP 대중교통' : '없음',
    geocode: KEYS.kakao ? '카카오 로컬' : 'Nominatim(OpenStreetMap)',
    weather: KEYS.kma ? '기상청 초단기실황 + Open-Meteo' : 'Open-Meteo',
    buildings: seoulManifest() ? `OpenStreetMap 서울 사전 구축 (${seoulManifest().sourceModified.slice(0, 10)} 기준, 건물 ${seoulManifest().stats.buildings.toLocaleString()}동)` : 'OpenStreetMap 건물(Overpass)',
    shelters: [
      KEYS.seoul ? `서울시 한파쉼터·기후동행쉼터${seoulShelterList.length ? ` ${seoulShelterList.length.toLocaleString()}곳` : ''}${seoulShelterErr ? ' (오류)' : ''}` : null,
      KEYS.safety ? '행정안전부 한파쉼터(전국)' : null,
      userShelters().length ? `스마트쉼터·온열의자 등 파일 데이터 ${userShelters().length}건` : null,
      'OSM(24시 편의점·정류장 쉘터·지하철 출입구)',
    ].filter(Boolean).join(' + '),
  };
}

// ───────────── HTTP ─────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()' };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS }); res.end(JSON.stringify(obj)); };
// 오류 메시지에 외부 API 응답이 섞여 나갈 수 있으니, 혹시 들어 있을 키 값은 가림
const scrub = (msg) => Object.values(KEYS).filter((k) => k && k.length > 8).reduce((m, k) => m.split(k).join('***').split(encodeURIComponent(k)).join('***'), String(msg));

// ───────────── 요청 제한 (IP별, 고정 창) ─────────────
// 카카오 대중교통(하루 1,000건)·날씨 API를 한 사람이 다 쓰지 않게
const LIMITS = { '/api/plan': [15, 10 * 60000], '/api/arrival': [8, 60000], '/api/geocode': [60, 10 * 60000], '/api/spots': [40, 10 * 60000], '/api/weather': [40, 10 * 60000] };
const hits = new Map();
function limited(req, pathname) {
  const lim = LIMITS[pathname];
  if (!lim) return false;
  // Cloud Run 등 프록시 뒤에서는 X-Forwarded-For의 첫 주소가 실제 사용자
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  // 이 컴퓨터에서 직접 부르는 요청(개발·측정 스크립트)은 제한 안 함
  if (!req.headers['x-forwarded-for'] && /^(::1|127.0.0.1|::ffff:127.0.0.1)$/.test(ip)) return false;
  const key = pathname + '|' + ip, now = Date.now();
  let h = hits.get(key);
  if (!h || now - h.t > lim[1]) { h = { t: now, n: 0 }; hits.set(key, h); }
  return ++h.n > lim[0];
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now - h.t > 15 * 60000) hits.delete(k); }, 5 * 60000).unref();
const parseLL = (s) => { const [a, b] = String(s || '').split(',').map(Number); return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null; };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (limited(req, url.pathname)) return send(res, 429, { error: '요청이 너무 많아요. 잠시 후 다시 시도해 주세요.' });
    if (url.pathname === '/api/config') return send(res, 200, { providers: providers() });
    if (url.pathname === '/api/geocode') return send(res, 200, await geocode(url.searchParams.get('q') || ''));
    if (url.pathname === '/api/plan') {
      const from = parseLL(url.searchParams.get('from')), to = parseLL(url.searchParams.get('to'));
      if (!from || !to) return send(res, 400, { error: 'from, to 좌표가 필요합니다 (lat,lng)' });
      const t = url.searchParams.get('time');
      const when = t ? new Date(t) : new Date();
      if (Number.isNaN(when.getTime()) || Math.abs(when - Date.now()) > 2 * 86400000) return send(res, 400, { error: '출발 시각은 지금부터 이틀 안으로 정해 주세요' });
      const warmth = Math.min(1, Math.max(0, Number(url.searchParams.get('warmth') ?? 0.6)));
      return send(res, 200, await plan({ from, to, when, warmth, sim: url.searchParams.get('sim'), isNow: !t || Math.abs(when - Date.now()) < 5 * 60000 }));
    }
    if (url.pathname === '/api/arrival') {
      // 따라가기 중 정류장 근처에서 호출: 여러 노선 중 가장 먼저 오는 버스
      const sp = url.searchParams, stop = { name: sp.get('stop') || '' };
      const routes = (sp.get('routes') || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 3);
      if (!stop.name || !routes.length) return send(res, 400, { error: 'stop, routes가 필요합니다' });
      if (!KEYS.kma || Date.now() < busRealtimeOffUntil) return send(res, 200, { realtime: false });
      let best = null;
      for (const no of routes) {
        try {
          const rt = await cached(`arr:${stop.name}:${no}`, 20000, async () => { const r = await seoulBusWait(fetchJson, KEYS.kma, stop, no, sp.get('next')); return r && { ...r, t: Date.now() }; });
          // 20초 캐시: 받은 뒤 지난 시간만큼 빼서 돌려줌
          const sec = rt ? Math.max(0, rt.sec - Math.round((Date.now() - rt.t) / 1000)) : null;
          if (rt && (!best || sec < best.sec)) best = { route: no, sec, next: rt.next, msg: rt.msg };
        } catch (e) { if (/40[13]/.test(e.message)) { busRealtimeOffUntil = Date.now() + 10 * 60000; break; } }
      }
      return send(res, 200, best ? { realtime: true, ...best, at: new Date().toISOString() } : { realtime: false });
    }
    if (url.pathname === '/api/spots') {
      const p = parseLL(url.searchParams.get('at'));
      if (!p) return send(res, 400, { error: 'at 좌표가 필요합니다' });
      const d = 0.006;
      const bb = [p[0] - d, p[1] - d * 1.25, p[0] + d, p[1] + d * 1.25];
      const [osm, cold] = await Promise.all([osmFeatures(bb).catch(() => null), coldShelters(bb).catch(() => [])]);
      const spots = withStatus(await warmPlaces(bb, osm?.spots || [], cold), new Date()).filter((s) => haversine(p, [s.lat, s.lng]) < 900);
      return send(res, 200, { spots, indoorWays: osm?.indoorWays || [], ok: !!osm });
    }
    if (url.pathname === '/api/weather') {
      const p = parseLL(url.searchParams.get('at')) || [37.5665, 126.978];
      const now = new Date();
      const wx = await getWeather(p[0], p[1], now);
      const sun = sunPosition(now, p[0], p[1]);
      wx.feel = feelSummary(wx, sun, radiationFor(wx, sun));
      return send(res, 200, wx);
    }
    // 정적 파일
    let file = path.normalize(path.join(ROOT, 'public', url.pathname === '/' ? 'index.html' : url.pathname));
    if (!file.startsWith(path.join(ROOT, 'public'))) return send(res, 403, { error: 'forbidden' });
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, { error: 'not found' });
    if (file.endsWith('.html')) {
      // TMAP 지도 SDK는 document.write 방식이라 HTML에 직접 넣어야 함 (키가 없으면 Leaflet 대체 지도)
      const sdk = KEYS.tmap ? `<script src="https://apis.openapi.sk.com/tmap/vectorjs?version=1&appKey=${encodeURIComponent(KEYS.tmap)}"></script>` : '';
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', ...SEC_HEADERS });
      // 공유 미리보기용 절대 주소 (Cloud Run 등 프록시 뒤에서는 https)
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim().replace(/[^A-Za-z0-9.:-]/g, '');
      const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() === 'https' ? 'https' : 'http';
      return res.end(fs.readFileSync(file, 'utf8').replace('<!--TMAP_SDK-->', sdk).split('%ORIGIN%').join(`${proto}://${host}`));
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=300', ...SEC_HEADERS });
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    console.error(err);
    send(res, err.status || 502, { error: scrub(err.message || err) });
  }
});

// 점검 스크립트 등에서 import 할 때는 서버를 띄우지 않음
export { KEYS, geocode, kmaNow, tmapRoute, getWeather, coldShelters, openStatus, osmFeatures };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => {
    console.log(`따뜨시 실행 중 → http://localhost:${PORT}`);
    console.log('연동 상태:', providers());
  });
}
