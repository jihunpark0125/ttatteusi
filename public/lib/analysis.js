// 따뜨시 분석 엔진 — 서버(Node)와 브라우저 양쪽에서 쓰는 순수 함수 모음.
// 모든 수치는 "보행자 체감" 휴리스틱이며, 실측 기반 보정이 필요합니다 (README 참고).

import { feelTemp, coldScore, COLD_MINUTE_UTCI } from './thermal.js';

export const PED = 0.7;         // 10m 관측 풍속 → 보행 높이(1.5m) 감쇠 (도시 거칠기 근사)
const INDOOR_FEEL = 18;         // 실내·지하 체감 (추위 점수 0)
const R_LAT = 110540;           // m per degree latitude
const R_LNG = 111320;           // m per degree longitude at equator
const RAD = Math.PI / 180;

// ───────────── 좌표계 ─────────────
export function makeProjector(lat0, lng0) {
  const kx = Math.cos(lat0 * RAD) * R_LNG;
  return {
    toXY: (lat, lng) => [(lng - lng0) * kx, (lat - lat0) * R_LAT],
    toLatLng: (x, y) => [lat0 + y / R_LAT, lng0 + x / kx],
  };
}

export function haversine(a, b) {
  const dLat = (b[0] - a[0]) * RAD, dLng = (b[1] - a[1]) * RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(s));
}

// 방위각(0=북, 시계방향) → 단위벡터 (x=동, y=북)
const dirVec = (azDeg) => [Math.sin(azDeg * RAD), Math.cos(azDeg * RAD)];

// ───────────── 체감온도 ─────────────
// 기상청 겨울철 체감온도 (JAG/TI): T ≤ 10°C, V ≥ 4.8km/h 에서 유효
export function windChill(tempC, windKmh) {
  if (tempC > 10 || windKmh < 4.8) return tempC;
  const v = Math.pow(windKmh, 0.16);
  return 13.12 + 0.6215 * tempC - 11.37 * v + 0.3965 * v * tempC;
}

// 햇볕의 효과는 thermal.js 의 평균복사온도(SolarCal) → UTCI 로 계산합니다.

// ───────────── 태양 위치 (SunCalc 공식 축약판) ─────────────
export function sunPosition(date, lat, lng) {
  const dayMs = 86400000, J1970 = 2440588, J2000 = 2451545;
  const d = date.valueOf() / dayMs - 0.5 + J1970 - J2000;
  const e = RAD * 23.4397;
  const M = RAD * (357.5291 + 0.98560028 * d);
  const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const L = M + C + RAD * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const ra = Math.atan2(Math.sin(L) * Math.cos(e), Math.cos(L));
  const lw = RAD * -lng, phi = RAD * lat;
  const H = RAD * (280.16 + 360.9856235 * d) - lw - ra;
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const azS = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi));
  // azS: 남쪽 기준 → 북쪽 기준 방위각으로 변환
  return { altitude: alt / RAD, azimuth: ((azS / RAD) + 180 + 360) % 360 };
}

// ───────────── 건물 높이 격자 (래스터) ─────────────
// 건물 다각형을 1~2m 격자에 '그 칸의 건물 높이'로 칠해 두고, 광선은 격자를 따라 걸으며 배열만 읽음.
// 다각형 교차 검사보다 수십 배 빠름 (경로 엔진이 수만 지점의 바람·그늘을 계산하기 위함).
// buildings: [{ ring: [[lat,lng],...], height: m }]
export function buildBuildingIndex(buildings, proj) {
  const polys = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const b of buildings) {
    if (!b.ring || b.ring.length < 3 || !(b.height > 0)) continue;
    const pts = b.ring.map(([la, ln]) => proj.toXY(la, ln));
    for (const [x, y] of pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    polys.push({ pts, h: b.height });
  }
  if (!polys.length) return { raster: null, count: 0 };
  const pad = 60;
  minX -= pad; minY -= pad; maxX += pad; maxY += pad;
  let res = 1;
  while (((maxX - minX) / res) * ((maxY - minY) / res) > 12e6) res += 0.5; // 메모리 상한 약 48MB
  const W = Math.ceil((maxX - minX) / res) + 1, H = Math.ceil((maxY - minY) / res) + 1;
  const r = new Float32Array(W * H);
  for (const { pts, h } of polys) {
    let y0 = Infinity, y1 = -Infinity;
    for (const p of pts) { y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
    const j0 = Math.max(0, Math.ceil((y0 - minY) / res - 0.5)), j1 = Math.min(H - 1, Math.floor((y1 - minY) / res - 0.5));
    for (let j = j0; j <= j1; j++) {
      const cy = minY + (j + 0.5) * res, xs = [];
      for (let a = 0, b = pts.length - 1; a < pts.length; b = a++) {
        const [xa, ya] = pts[a], [xb, yb] = pts[b];
        if ((ya > cy) !== (yb > cy)) xs.push(xa + ((cy - ya) * (xb - xa)) / (yb - ya));
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const i0 = Math.max(0, Math.ceil((xs[k] - minX) / res - 0.5)), i1 = Math.min(W - 1, Math.floor((xs[k + 1] - minX) / res - 0.5));
        for (let i = i0, o = j * W + i0; i <= i1; i++, o++) if (r[o] < h) r[o] = h;
      }
    }
  }
  return { raster: r, W, H, res, minX, minY, count: polys.length };
}

const heightAt = (R, x, y) => {
  const i = Math.floor((x - R.minX) / R.res), j = Math.floor((y - R.minY) / R.res);
  return i < 0 || j < 0 || i >= R.W || j >= R.H ? 0 : R.raster[j * R.W + i];
};

// (x,y)에서 방위각 az 방향으로 maxDist 까지 광선 → 맞은 건물들 [{dist, h}] (가까운 순)
// 출발점이 건물 안(지하·통로 위)이면 그 건물은 무시
export function castRay(index, x, y, azDeg, maxDist) {
  if (!index?.raster) return [];
  const [ux, uy] = dirVec(azDeg);
  const step = index.res * 0.8;
  const hits = [];
  let skipping = heightAt(index, x, y) > 0, run = null;
  for (let d = step; d <= maxDist; d += step) {
    const h = heightAt(index, x + ux * d, y + uy * d);
    if (h > 0) {
      if (skipping) continue;
      if (!run) run = { dist: d, h }; else if (h > run.h) run.h = h;
    } else {
      skipping = false;
      if (run) { hits.push(run); run = null; }
    }
  }
  if (run) hits.push(run);
  return hits;
}

// 그늘 전용 빠른 판정: 태양 쪽으로 걸으며 '그 거리에서 해를 가릴 만큼 높은 칸'이 있는지
function shadedByRaster(R, x, y, sun) {
  const tanA = Math.tan(sun.altitude * RAD);
  const [ux, uy] = dirVec(sun.azimuth);
  const maxDist = Math.min(250, 150 / Math.max(tanA, 0.05));
  const step = R.res * 0.8;
  let skipping = heightAt(R, x, y) > 0;
  for (let d = step; d <= maxDist; d += step) {
    const h = heightAt(R, x + ux * d, y + uy * d);
    if (h <= 0) { skipping = false; continue; }
    if (!skipping && h > d * tanA + 1.5) return true;
  }
  return false;
}

// ───────────── 지점별 미기후 ─────────────
// 바람: 10m 기상관측 풍속을 보행 높이로 낮추고, 건물 차폐/협곡(빌딩풍) 효과를 곱함
export function localWindFactor(index, x, y, segBearing, windFromDeg) {
  if (!index) return { factor: PED, tag: 'unknown', walled: false };

  // 1) 바람이 불어오는 쪽에 건물이 가까이 있으면 바람 그늘(wake)
  const up = castRay(index, x, y, windFromDeg, 60);
  let shelter = 1;
  if (up.length) {
    const { dist, h } = up[0];
    const wake = Math.max(8, 4 * h); // 건물 높이의 ~4배까지 감속 구역
    if (dist < wake) shelter = 0.3 + 0.7 * (dist / wake);
  }

  // 2) 거리 방향이 풍향과 나란하고 양옆이 막혀 있으면 협곡 가속
  let axisDiff = Math.abs(((segBearing - windFromDeg) % 180 + 180) % 180);
  axisDiff = Math.min(axisDiff, 180 - axisDiff); // 0 = 바람과 나란한 길
  const left = castRay(index, x, y, segBearing - 90, 30)[0];
  const right = castRay(index, x, y, segBearing + 90, 30)[0];
  const walled = left && right && left.h >= 12 && right.h >= 12;
  const canyon = walled && axisDiff < 35 ? 1 + 0.45 * (1 - axisDiff / 35) * Math.min(1, (left.h + right.h) / 80) : 1;

  // 3) 고층 건물 모서리/하강풍 (차폐되지 않은 지점 근처 50m 이상 건물)
  const nearTall = [left, right].some((b) => b && b.h >= 50 && b.dist < 20);
  const downwash = nearTall && shelter > 0.85 ? 1.2 : 1;

  const factor = PED * shelter * canyon * downwash;
  let tag = 'open';
  if (shelter < 0.7) tag = 'sheltered';
  else if (canyon > 1.15 || downwash > 1) tag = 'gusty';
  return { factor, tag, walled: !!(left && right) };
}

export function isShaded(index, x, y, sun) {
  if (sun.altitude <= 0) return true;
  if (!index) return null;            // 건물 데이터 없음 → 모름
  if (!index.raster) return false;    // 주변에 건물이 하나도 없음
  return shadedByRaster(index, x, y, sun);
}

// ───────────── 경로 분석 ─────────────
// route: { coords: [[lat,lng],...], duration(s), distance(m) }
// ctx: { index, proj, weather, sun, sunsToday, indoorSegments(XY 선분들), elevations?, sampleStep }
export function analyzeRoute(route, ctx) {
  const { index, proj, weather } = ctx;
  const step = ctx.sampleStep || 12;
  const pts = route.coords.map(([la, ln]) => proj.toXY(la, ln));
  const samples = [];
  let carried = 0;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 0.01) continue;
    const bearing = (Math.atan2(x1 - x0, y1 - y0) / RAD + 360) % 360;
    let d = step - carried;
    while (d <= len) {
      const t = d / len;
      samples.push({ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t, bearing, len: step, seg: i - 1 });
      d += step;
    }
    carried = len - (d - step);
  }
  if (!samples.length && pts.length) samples.push({ x: pts[0][0], y: pts[0][1], bearing: 0, len: route.distance || 1 });

  // 빙판에는 물기가 필요: 최근 비·눈 또는 쌓인 눈. 물기 없이 건조한 한파는 결빙 경고를 내지 않음
  const moisture = weather.recentPrecipMm >= 0.3 || weather.recentSnowCm > 0 || weather.snowDepthCm > 0;
  // 서리: 물기가 없어도 공기가 거의 포화(습도 85% 이상)면 그늘진 바닥에 생길 수 있음 → '주의'까지만
  const frostAir = (weather.rh ?? 0) >= 85;
  const freezing = weather.temp <= 2 || weather.minTemp24h <= 0;
  const windKmh = weather.windMs * 3.6;

  // 구간별 도착 시각: 경로 엔진과 같은 15분 단위로 그 시각의 해 위치·일사량을 씀
  const sunByBucket = new Map();
  const sunFor = (idx) => {
    if (!ctx.sunAt) return { sun: ctx.sun, rad: ctx.rad };
    const min = ((idx + 0.5) / samples.length) * (route.duration / 60);
    const b = Math.floor(min / 15);
    if (!sunByBucket.has(b)) { const sun = ctx.sunAt(b * 15 + 7.5); sunByBucket.set(b, { sun, rad: ctx.radAt ? ctx.radAt(sun) : ctx.rad }); }
    return sunByBucket.get(b);
  };

  for (const [si, s] of samples.entries()) {
    // 경로 엔진이 구간별 실내 여부를 알면 그걸 쓰고(정확), 모르면 지하 통로와의 거리로 추정
    s.indoor = route.segIndoor ? !!route.segIndoor[s.seg] : isNearIndoor(ctx.indoorSegments, s.x, s.y);
    if (s.indoor) {
      Object.assign(s, { feel: Math.max(weather.temp, INDOOR_FEEL), windKmh: 0, shaded: true, windTag: 'indoor', ice: 0 });
      continue;
    }
    const w = localWindFactor(index, s.x, s.y, s.bearing, weather.windDir);
    const { sun: sunHere, rad: radHere } = sunFor(si);
    const shaded = isShaded(index, s.x, s.y, sunHere);
    s.windKmh = windKmh * w.factor;   // 보행 높이 추정 풍속 (지도 색·바람 노출량용)
    s.windTag = w.tag;
    s.shaded = shaded;
    // 체감온도 = UTCI(기온, 습도, 국지 보정 10m 풍속, 햇볕을 반영한 평균복사온도)
    s.feel = feelTemp({
      ta: weather.temp, rh: weather.rh, windMs10: weather.windMs, localFactor: w.factor / PED,
      altDeg: sunHere.altitude, rad: radHere, sunFrac: shaded === false ? 1 : shaded === true ? 0 : 0.5,
      skyView: w.walled ? 0.5 : 0.8,
    });

    // 결빙: 습기 + 영하권 + 오늘 낮 대부분 그늘(+ 경사)
    let ice = 0;
    if (freezing && index && ctx.sunsToday?.length) {
      const shadeCount = ctx.sunsToday.filter((sp) => isShaded(index, s.x, s.y, sp)).length;
      const shadeFrac = shadeCount / ctx.sunsToday.length;
      // 겨울엔 해가 낮아 도심 보도 대부분이 '대부분 그늘'이라, 그것만으로 경고하면 길 전체가 빨개짐
      // → 하루 종일 그늘(해가 한 번도 안 드는 곳)만 주의, 쌓인 눈이 있으면 75% 그늘부터 주의. 위험은 아래 경사 조건에서만
      if (moisture) ice = shadeFrac === 1 || (weather.snowDepthCm > 0 && shadeFrac >= 0.75) ? 1 : 0;
      else if (frostAir && weather.temp <= -2 && shadeFrac === 1) { ice = 1; s.frost = true; } // 서리
    }
    s.ice = ice;
  }

  // 경사 반영: 고도 샘플이 있으면 경사 5% 이상 + 결빙 위험 → 한 단계 상향
  if (ctx.slopeAt) for (const s of samples) {
    if (s.indoor) continue; // 지하·실내는 결빙 없음
    if (s.ice >= 1 && !s.frost && ctx.slopeAt(s.x, s.y) >= 0.05) s.ice = Math.min(2, s.ice + 1);
    if (s.ice === 0 && freezing && moisture && s.shaded && ctx.slopeAt(s.x, s.y) >= 0.08) s.ice = 1;
  }

  const n = samples.length;
  const sum = (f) => samples.reduce((a, s) => a + f(s), 0);
  const outdoor = samples.filter((s) => !s.indoor);
  const stats = {
    avgFeel: sum((s) => s.feel) / n,
    minFeel: Math.min(...samples.map((s) => s.feel)),
    sunnyPct: outdoor.length ? (100 * outdoor.filter((s) => s.shaded === false).length) / outdoor.length : 0,
    gustyPct: outdoor.length ? (100 * outdoor.filter((s) => s.windTag === 'gusty').length) / outdoor.length : 0,
    shelteredPct: outdoor.length ? (100 * outdoor.filter((s) => s.windTag === 'sheltered').length) / outdoor.length : 0,
    indoorPct: (100 * (n - outdoor.length)) / n,
    iceDanger: samples.filter((s) => s.ice === 2).length,
    iceCaution: samples.filter((s) => s.ice === 1).length,
    iceDangerM: samples.filter((s) => s.ice === 2).length * step,
    iceM: samples.filter((s) => s.ice > 0).length * step,
  };
  const minutesPerSample = (route.duration / 60) / n;
  // 추위 점수: Σ (9°C − UTCI) × 분 × 활동 보정 — 낮을수록 따뜻하게 가는 길
  stats.coldScore = sum((s) => coldScore(s.feel, minutesPerSample, s.indoor ? 'indoor' : 'walk'));
  // 밖에서 추운 시간: UTCI 0°C 미만(중간 추위 이상)인 바깥 시간(분)
  stats.coldMinutes = sum((s) => (!s.indoor && s.feel < COLD_MINUTE_UTCI ? minutesPerSample : 0));
  // 바람 노출량: 기온과 무관하게 '맞는 바람(km/h) × 걷는 시간(분)' — 추천의 핵심 기준
  stats.windDose = sum((s) => s.windKmh * minutesPerSample);
  stats.avgWindMs = outdoor.length ? outdoor.reduce((a, s) => a + s.windKmh, 0) / outdoor.length / 3.6 : 0;

  return {
    samples: samples.map((s) => {
      const [lat, lng] = proj.toLatLng(s.x, s.y);
      return { lat: +lat.toFixed(6), lng: +lng.toFixed(6), feel: +s.feel.toFixed(1), wind: +s.windKmh.toFixed(1), windTag: s.windTag, shaded: s.shaded, ice: s.ice, indoor: s.indoor };
    }),
    stats: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, +v.toFixed(1)])),
  };
}

// 종합 비용(분 단위 환산): 시간 + 바람 노출(핵심) + 추위 + 결빙. warmth: 0(빠름 우선) ~ 1(바람 피하기 우선)
// 바람 노출 12km/h(≈3.3m/s)를 1분 덜 맞는 것 ≈ warmth 0.6에서 약 0.9분 더 걷는 가치
export function routeCost(route, stats, warmth) {
  const minutes = route.duration / 60;
  return minutes * (1 - warmth * 0.5)
    + stats.windDose * warmth * 0.12
    + stats.coldScore * warmth * 0.02
    + (stats.iceDanger * 1.2 + stats.iceCaution * 0.3) * (0.3 + warmth);
}

export function makeIndoorSegments(ways, proj) {
  const segs = [];
  for (const w of ways) {
    const p = w.map(([la, ln]) => proj.toXY(la, ln));
    for (let i = 1; i < p.length; i++) segs.push([p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]]);
  }
  return segs;
}

function isNearIndoor(segs, x, y, tol = 7) {
  if (!segs || !segs.length) return false;
  for (const [ax, ay, bx, by] of segs) {
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2));
    if (Math.hypot(ax + t * dx - x, ay + t * dy - y) < tol) return true;
  }
  return false;
}

// 기상청 단기예보 격자 변환 (위경도 → nx, ny), LCC DFS 공식
export function toKmaGrid(lat, lng) {
  const RE = 6371.00877, GRID = 5.0, SLAT1 = 30.0 * RAD, SLAT2 = 60.0 * RAD, OLON = 126.0 * RAD, OLAT = 38.0 * RAD, XO = 43, YO = 136;
  const re = RE / GRID;
  let sn = Math.tan(Math.PI * 0.25 + SLAT2 * 0.5) / Math.tan(Math.PI * 0.25 + SLAT1 * 0.5);
  sn = Math.log(Math.cos(SLAT1) / Math.cos(SLAT2)) / Math.log(sn);
  let sf = Math.tan(Math.PI * 0.25 + SLAT1 * 0.5);
  sf = (Math.pow(sf, sn) * Math.cos(SLAT1)) / sn;
  let ro = Math.tan(Math.PI * 0.25 + OLAT * 0.5);
  ro = (re * sf) / Math.pow(ro, sn);
  let ra = Math.tan(Math.PI * 0.25 + lat * RAD * 0.5);
  ra = (re * sf) / Math.pow(ra, sn);
  let theta = lng * RAD - OLON;
  if (theta > Math.PI) theta -= 2 * Math.PI;
  if (theta < -Math.PI) theta += 2 * Math.PI;
  theta *= sn;
  return { nx: Math.floor(ra * Math.sin(theta) + XO + 0.5), ny: Math.floor(ro - ra * Math.cos(theta) + YO + 0.5) };
}
