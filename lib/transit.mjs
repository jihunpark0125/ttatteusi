// 대중교통 + 따뜻하게 기다리기
// - TMAP 대중교통 API로 경로(걷기·버스·지하철 구간)를 받고
// - 걷기 구간은 추위 점수로, 버스 대기는 '서서 기다리는 추위'로, 지하철 대기·탑승은 0으로 계산
// - 버스 정류장 근처 실내(24시 매장·역사·쉼터)가 있으면 "안에서 기다리다 도착 직전에 나가기"를 안내
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { haversine } from '../public/lib/analysis.js';

// ───────────── TMAP 대중교통 응답 해석 ─────────────
const parseLine = (s) => (s || '').trim().split(/\s+/).filter(Boolean).map((p) => { const [lng, lat] = p.split(',').map(Number); return [lat, lng]; });
const pt = (o) => ({ name: o?.name || '', lat: +o?.lat, lng: +o?.lon });

export function parseTransit(json) {
  const its = json?.metaData?.plan?.itineraries || [];
  return its.map((it) => {
    const legs = it.legs.map((l) => {
      let coords = [];
      if (l.mode === 'WALK') {
        if (l.steps) for (const s of l.steps) { const c = parseLine(s.linestring); if (coords.length && c.length) c.shift(); coords.push(...c); }
        else coords = parseLine(l.passShape?.linestring);
      } else coords = parseLine(l.passShape?.linestring);
      const start = pt(l.start), end = pt(l.end);
      if (!coords.length) coords = [[start.lat, start.lng], [end.lat, end.lng]];
      return {
        mode: l.mode, sec: l.sectionTime || 0, dist: l.distance || 0, start, end, coords,
        route: l.route ? l.route.replace(/^[^:]*:/, '') : '', routeType: l.route?.includes(':') ? l.route.split(':')[0] : '',
        color: l.routeColor ? '#' + l.routeColor : null,
        stops: (l.passStopList?.stations || []).length,
        nextStop: l.passStopList?.stations?.[1]?.stationName || null, // 방향 구분용
      };
    });
    // 지하철 ↔ 지하철 사이 걷기는 역 안 환승 → 실내
    legs.forEach((l, i) => { if (l.mode === 'WALK' && legs[i - 1]?.mode === 'SUBWAY' && legs[i + 1]?.mode === 'SUBWAY') l.indoor = true; });
    return { legs, fare: it.fare?.regular?.totalFare ?? null, transfers: it.transferCount ?? 0, rideSec: it.totalTime };
  });
}

// ───────────── 카카오 대중교통 경로 조회 응답 해석 ─────────────
// 카카오는 출발지→첫 정류장, 마지막 정류장→도착지 걷기를 구간으로 주지 않음 → 직선 거리 × 1.3, 1.2m/s로 만들어 넣음
const WALK_DETOUR = 1.3, WALK_MS = 1.2;
const KMODE = { BUS: 'BUS', SUBWAY: 'SUBWAY', WALKING: 'WALK' };
function walkLeg(a, b, nameA = '', nameB = '') {
  const dist = Math.round(haversine([a[0], a[1]], [b[0], b[1]]) * WALK_DETOUR);
  return { mode: 'WALK', approx: true, sec: Math.round(dist / WALK_MS), dist, start: { name: nameA, lat: a[0], lng: a[1] }, end: { name: nameB, lat: b[0], lng: b[1] },
    coords: [a, b], route: '', routeType: '', color: null, stops: 0, nextStop: null };
}
// 카카오는 시각과 상관없이 심야(N·심야)·새벽(새벽A…) 버스를 섞어 줌 → 운행 시간대가 아니면 뺌
const kstHour = (d) => (d.getUTCHours() + 9) % 24;
export function busRunsAt(name, hour) {
  if (/심야|^Nd/.test(name)) return hour >= 23 || hour < 5;
  if (/새벽/.test(name)) return hour >= 3 && hour < 7;
  if (/퇴근/.test(name)) return hour >= 16 && hour < 21; // 맞춤버스 '(평일 퇴근)'
  if (/출근/.test(name)) return hour >= 6 && hour < 10;
  return true;
}
export function parseKakaoTransit(json, from, to, { max = 6, when = new Date() } = {}) {
  const hour = kstHour(when);
  const routes = (json?.routes || []).filter((r) => r.steps.every((s) => s.properties.type !== 'BUS' || (s.properties.vehicles || []).some((v) => busRunsAt(v.name, hour))));
  // 종류(지하철/버스/버스+지하철)별로 빠른 것 2개씩 → 최대 6개 (경로마다 걷기 구간 분석이 들어가 너무 많으면 느림)
  const byType = {};
  for (const r of [...routes].sort((a, b) => a.properties.totalTime - b.properties.totalTime)) (byType[r.properties.type] ||= []).push(r);
  const picked = Object.values(byType).flatMap((rs) => rs.slice(0, 2)).sort((a, b) => a.properties.totalTime - b.properties.totalTime).slice(0, max);
  return picked.map((r) => {
    const legs = [];
    for (const s of r.steps) {
      const p = s.properties, mode = KMODE[p.type];
      if (!mode) continue;
      const coords = (s.path?.points || []).map(([lng, lat]) => [lat, lng]);
      if (coords.length < 2) continue;
      const stops = p.stops || [], v = (p.vehicles || []).filter((x) => mode !== 'BUS' || busRunsAt(x.name, hour));
      legs.push({
        mode, sec: p.time || 0, dist: p.distance || 0, coords,
        start: { name: stops[0]?.name || '', lat: coords[0][0], lng: coords[0][1] },
        end: { name: stops.at(-1)?.name || '', lat: coords.at(-1)[0], lng: coords.at(-1)[1] },
        route: v[0]?.name || '', routeType: v[0]?.type || '', color: null,
        alts: [...new Set(v.map((x) => x.name))],                  // 같은 구간을 가는 다른 노선 (아무거나 타도 됨)
        stops: stops.length, nextStop: stops[1]?.name || null,
      });
    }
    if (!legs.length) return null;
    const first = legs[0], last = legs.at(-1);
    legs.unshift(walkLeg(from, [first.start.lat, first.start.lng], '출발', first.start.name));
    legs.push(walkLeg([last.end.lat, last.end.lng], to, last.end.name, '도착'));
    legs.forEach((l, i) => { if (l.mode === 'WALK' && legs[i - 1]?.mode === 'SUBWAY' && legs[i + 1]?.mode === 'SUBWAY') l.indoor = true; });
    const ride = legs.filter((l) => l.mode !== 'WALK');
    return { legs, fare: r.properties.fare?.value ?? r.properties.fare?.min ?? null, transfers: r.properties.transfers ?? Math.max(0, ride.length - 1), rideSec: r.properties.totalTime };
  }).filter(Boolean);
}

// 카카오 우선(무료 일 1,000건, 장기 저장 안 함). 실패하면 TMAP
// 카카오 무료 한도(일 1,000건)를 넘겨 유료 과금되지 않게 하루 950건에서 멈춤 (한국 날짜 기준, 서버 메모리)
const KAKAO_DAILY = 950;
const kakaoUse = { day: '', n: 0 };
const kstDay = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
export async function fetchTransitAny(fetchJson, keys, from, to, when = new Date()) {
  let kErr = null;
  if (kakaoUse.day !== kstDay()) { kakaoUse.day = kstDay(); kakaoUse.n = 0; }
  if (keys.kakao && kakaoUse.n >= KAKAO_DAILY) kErr = new Error('카카오 대중교통 오늘 사용량을 다 썼어요');
  else if (keys.kakao) {
    kakaoUse.n++;
    try {
      const j = await fetchJson(`https://dapi.kakao.com/v2/routing/publictraffic?start_x=${from[1]}&start_y=${from[0]}&end_x=${to[1]}&end_y=${to[0]}`,
        { headers: { Authorization: 'KakaoAK ' + keys.kakao } }, 15000);
      const its = parseKakaoTransit(j, from, to, { when });
      if (its.length) return its;
      kErr = new Error('대중교통 경로 없음');
    } catch (e) {
      kErr = /429/.test(e.message) ? new Error('카카오 대중교통 무료 사용량(일 1,000건)을 다 썼어요') : e;
      console.warn('[카카오 대중교통]', e.message);
    }
  }
  if (keys.tmap) {
    try { return await fetchTransit(fetchJson, keys.tmap, from, to); } catch (e) { if (!kErr) throw e; }
  }
  throw kErr || new Error('대중교통 키가 없어요');
}

// TMAP 대중교통은 무료 일일 한도가 작아서, 경로 구성(실시간 아님)은 출발·도착 약 100m 단위로 12시간 디스크 저장
const T_CACHE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'cache', 'transit');
export async function fetchTransit(fetchJson, key, from, to, count = 5) {
  const k = `${from.map((v) => v.toFixed(3)).join('_')}__${to.map((v) => v.toFixed(3)).join('_')}`;
  const file = path.join(T_CACHE, k + '.json');
  try { if (Date.now() - fs.statSync(file).mtimeMs < 12 * 3600000) return parseTransit(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* 없음 */ }
  const body = { startX: String(from[1]), startY: String(from[0]), endX: String(to[1]), endY: String(to[0]), count, lang: 0, format: 'json' };
  let j;
  try {
    j = await fetchJson('https://apis.openapi.sk.com/transit/routes', {
      method: 'POST', headers: { appKey: key, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
    }, 15000);
  } catch (e) {
    if (/429|QUOTA/i.test(e.message)) throw new Error('TMAP 대중교통 무료 사용량(일일 한도)을 다 써서 오늘은 대중교통 경로를 볼 수 없어요');
    if (/403/.test(e.message)) throw new Error('TMAP 대중교통 상품이 앱에 연결돼 있지 않아요');
    throw e;
  }
  if (j?.result?.status && j.result.status !== 0 && !j.metaData) throw new Error(j.result.message || '대중교통 경로 없음');
  fs.mkdirSync(T_CACHE, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(j));
  return parseTransit(j);
}

// ───────────── 서울 버스 실시간 도착 ─────────────
// 공공데이터포털 '서울특별시_버스도착정보조회 서비스'의 arrive/getArrInfoByRouteAll(노선 ID → 그 노선 전 정류소 도착정보)을 씀.
// 노선 번호("472") → 노선 ID 변환은 ① data/bus-routes.json(서울시 노선번호 목록 파일) ② '노선정보조회 서비스' API 순서로 시도.
// 하나라도 안 되면 null → 추정 대기시간 사용
const ROUTE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'bus-routes.json');
let routeMap = null;
function routeFromFile(no) {
  if (routeMap === null) { try { routeMap = JSON.parse(fs.readFileSync(ROUTE_FILE, 'utf8')); } catch { routeMap = {}; } }
  return routeMap[no] || null;
}
const routeIdCache = new Map();
async function busRouteId(fetchJson, k, no) {
  if (routeIdCache.has(no)) return routeIdCache.get(no);
  let id = routeFromFile(no);
  if (!id) {
    try {
      const j = await fetchJson(`http://ws.bus.go.kr/api/rest/busRouteInfo/getBusRouteList?serviceKey=${k}&strSrch=${encodeURIComponent(no)}&resultType=json`, {}, 6000);
      id = (j?.msgBody?.itemList || []).find((r) => r.busRouteNm === no)?.busRouteId || null;
    } catch { id = null; }
  }
  routeIdCache.set(no, id);
  return id;
}
// 노선 전체 정류소 목록에서 내 정류소 찾기: 이름이 같은 정류소가 양방향에 있으면 '다음 정류소 이름'으로 방향을 고름
export function pickStop(items, stopName, nextName) {
  const key = stopKey(stopName), nk = stopKey(nextName);
  const same = (a, b) => a && b && (a === b || (b.length >= 2 && a.includes(b)) || (a.length >= 2 && b.includes(a)));
  const idx = items.map((x, i) => (same(stopKey(x.stNm), key) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return null;
  if (nk) { const dir = idx.find((i) => items[i + 1] && same(stopKey(items[i + 1].stNm), nk)); if (dir != null) return items[dir]; }
  return items[idx[0]];
}

export async function seoulBusWait(fetchJson, serviceKey, stop, routeNo, nextStopName) {
  if (!serviceKey || !routeNo) return null;
  const k = serviceKey.includes('%') ? serviceKey : encodeURIComponent(serviceKey);
  const id = await busRouteId(fetchJson, k, String(routeNo));
  if (!id) return null;
  const j = await fetchJson(`http://ws.bus.go.kr/api/rest/arrive/getArrInfoByRouteAll?serviceKey=${k}&busRouteId=${id}&resultType=json`, {}, 6000);
  const items = (j?.msgBody?.itemList || []).sort((a, b) => +a.staOrd - +b.staOrd);
  const it = pickStop(items, stop.name, nextStopName);
  if (!it) return null;
  const sec = parseArrival(it.arrmsg1) ?? (+it.traTime1 > 0 ? +it.traTime1 : null);
  return sec == null ? null : { sec, msg: it.arrmsg1, next: parseArrival(it.arrmsg2), arsId: it.arsId };
}
// "3분12초후[2번째 전]" / "곧 도착" / "출발대기" / "운행종료"
export function parseArrival(msg) {
  if (!msg) return null;
  if (/곧 도착/.test(msg)) return 30;
  const m = msg.match(/(?:(\d+)분)?\s*(?:(\d+)초)?후/);
  if (m && (m[1] || m[2])) return (+(m[1] || 0)) * 60 + (+(m[2] || 0));
  return null;
}

// ───────────── 기다리는 곳 ─────────────
export const EST_WAIT = { BUS: 300, SUBWAY: 180 }; // 실시간 정보가 없을 때 추정 대기 (초)
const INDOOR_KINDS = new Set(['store24', 'mall', 'subway', 'coldShelter', 'climateShelter']); // 걸어가서 안에서 기다릴 곳

// 정류장 이름 비교용: "14-015 홍대입구역(중) 버스정류소" / "홍대입구역" → "홍대입구역"
export const stopKey = (s) => String(s || '').replace(/\b\d{2}-?\d{3}\b/g, '').replace(/\((중|중앙)\)/g, '').replace(/버스\s*정류[소장]|정류장|스마트\s*(셸|쉘|쉼)터|스마트안전쉼터|그린|용산형/g, '')
  .replace(/[^가-힣A-Za-z0-9]/g, '');

// 정류장 근처에서 기다릴 만한 곳: 실내(100m 이내) / 쉘터·온열의자(25m 이내)
// 스마트쉼터는 지번 주소로 좌표를 찍어 수십 m 어긋날 수 있어, 정류장 이름이 같으면 200m 안까지 인정
export function waitOptions(stop, spots) {
  const withD = spots.map((s) => ({ ...s, d: haversine([stop.lat, stop.lng], [s.lat, s.lng]) }));
  const key = stopKey(stop.name);
  const sameStop = (s) => key.length >= 2 && s.d <= 200 && (stopKey(s.name).includes(key) || (stopKey(s.name).length >= 2 && key.includes(stopKey(s.name))));
  const shelter = withD.filter((s) => ['shelter', 'heated', 'smartShelter'].includes(s.kind) && (s.d <= 25 || (s.kind === 'smartShelter' && sameStop(s))))
    // 난방되는 스마트쉼터를 먼저, 같은 종류끼리는 가까운 순
    .sort((a, b) => (b.kind === 'smartShelter') - (a.kind === 'smartShelter') || a.d - b.d)[0] || null;
  const indoor = withD.filter((s) => INDOOR_KINDS.has(s.kind) && s.d <= 100 && s.open !== false).sort((a, b) => a.d - b.d)[0] || null;
  return { shelter, indoor };
}
