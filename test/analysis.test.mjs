import test from 'node:test';
import assert from 'node:assert/strict';
import {
  windChill, sunPosition, makeProjector, buildBuildingIndex, castRay,
  localWindFactor, isShaded, analyzeRoute, toKmaGrid,
} from '../public/lib/analysis.js';

test('체감온도: 기상청 공식 값과 일치', () => {
  // -5°C, 20km/h → 약 -11.6°C (JAG/TI)
  assert.ok(Math.abs(windChill(-5, 20) - -11.6) < 0.1);
  assert.equal(windChill(15, 30), 15); // 10°C 초과는 그대로
  assert.equal(windChill(-5, 2), -5);  // 약풍은 그대로
});

test('태양 위치: 서울 동지 정오 고도 약 29°, 남쪽', () => {
  const s = sunPosition(new Date('2026-12-21T12:30:00+09:00'), 37.5665, 126.978);
  assert.ok(s.altitude > 27 && s.altitude < 31, `altitude ${s.altitude}`);
  assert.ok(s.azimuth > 170 && s.azimuth < 190, `azimuth ${s.azimuth}`);
  const night = sunPosition(new Date('2026-12-21T22:00:00+09:00'), 37.5665, 126.978);
  assert.ok(night.altitude < 0);
});

test('기상청 격자: 서울시청 → (60,127)', () => {
  assert.deepEqual(toKmaGrid(37.5665, 126.978), { nx: 60, ny: 127 });
});

// 원점에서 남쪽 20m 지점에 가로 60m, 높이 30m 건물
const proj = makeProjector(37.5, 127.0);
const box = (x0, y0, x1, y1, h) => ({ ring: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => proj.toLatLng(x, y)), height: h });
const index = buildBuildingIndex([box(-30, -40, 30, -20, 30)], proj);

test('광선: 남쪽 건물 감지, 북쪽은 없음', () => {
  const south = castRay(index, 0, 0, 180, 100);
  assert.equal(south.length, 1);
  assert.ok(Math.abs(south[0].dist - 20) < 1.5, `dist ${south[0].dist}`); // 1m 격자 오차 허용
  assert.equal(castRay(index, 0, 0, 0, 100).length, 0);
});

test('그늘: 남쪽 30m 건물 바로 북쪽은 겨울 낮에 그늘, 멀리는 양지', () => {
  const sun = { altitude: 29, azimuth: 180 };
  assert.equal(isShaded(index, 0, 0, sun), true);
  assert.equal(isShaded(index, 0, 60, sun), false);
});

test('바람: 남풍일 때 건물 뒤(북쪽)는 바람이 약해짐', () => {
  const behind = localWindFactor(index, 0, 0, 90, 180);
  const open = localWindFactor(index, 0, 200, 90, 180);
  assert.ok(behind.factor < open.factor);
  assert.equal(behind.tag, 'sheltered');
});

test('추천: 기온이 10°C를 넘어도 바람 덜 맞는 길이 더 낮은 비용', async () => {
  const { routeCost } = await import('../public/lib/analysis.js');
  const weather = { temp: 13, windMs: 6, windDir: 180, cloudCover: 100, recentPrecipMm: 0, snowDepthCm: 0, minTemp24h: 8 };
  const night = { altitude: -10, azimuth: 0 };
  const mk = (y) => ({ coords: [proj.toLatLng(-20, y), proj.toLatLng(20, y)], distance: 40, duration: 30 });
  const ctx = { index, proj, weather, sun: night, sunsToday: [], indoorSegments: [], sampleStep: 10 };
  const sheltered = analyzeRoute(mk(0), ctx);   // 남쪽 건물 뒤 (남풍 차단)
  const exposed = analyzeRoute(mk(200), ctx);   // 트인 곳
  assert.ok(sheltered.stats.windDose < exposed.stats.windDose);
  assert.ok(routeCost(mk(0), sheltered.stats, 0.6) < routeCost(mk(200), exposed.stats, 0.6));
});

test('경로 분석: 그늘·바람 그늘 지점이 결과에 반영되고 결빙 판정', () => {
  const route = { coords: [proj.toLatLng(-20, 0), proj.toLatLng(20, 0)], distance: 40, duration: 30 };
  const weather = { temp: -3, windMs: 6, windDir: 180, cloudCover: 0, recentPrecipMm: 2, snowDepthCm: 0, minTemp24h: -6 };
  const sun = { altitude: 29, azimuth: 180 };
  const r = analyzeRoute(route, { index, proj, weather, sun, sunsToday: [sun, { altitude: 25, azimuth: 150 }, { altitude: 25, azimuth: 210 }], indoorSegments: [], sampleStep: 10 });
  assert.ok(r.samples.length >= 3);
  assert.ok(r.samples.every((s) => s.shaded === true));
  assert.ok(r.stats.iceCaution > 0 && r.stats.iceDanger === 0, '평지 하루 종일 그늘 + 물기 → 주의');
  const sloped = analyzeRoute(route, { index, proj, weather, sun, sunsToday: [sun, { altitude: 25, azimuth: 150 }, { altitude: 25, azimuth: 210 }], indoorSegments: [], sampleStep: 10, slopeAt: () => 0.06 });
  assert.ok(sloped.stats.iceDanger > 0, '경사 5% 이상이면 위험');
});

test('결빙: 물기 없는 건조한 한파에는 경고 없음, 습한 날 서리는 주의까지만', () => {
  const route = { coords: [proj.toLatLng(-20, 0), proj.toLatLng(20, 0)], distance: 40, duration: 30 };
  const sun = { altitude: 29, azimuth: 180 };
  const base = { index, proj, sun, sunsToday: [sun, { altitude: 25, azimuth: 150 }, { altitude: 25, azimuth: 210 }], indoorSegments: [], sampleStep: 10, slopeAt: () => 0.1 };
  const dry = { temp: -8, rh: 45, windMs: 7, windDir: 315, cloudCover: 10, recentPrecipMm: 0, recentSnowCm: 0, snowDepthCm: 0, minTemp24h: -11 };
  assert.equal(analyzeRoute(route, { ...base, weather: dry }).stats.iceM, 0, '건조한 한파: 그늘·경사여도 결빙 없음');
  const humid = { ...dry, rh: 92 };
  const r = analyzeRoute(route, { ...base, weather: humid });
  assert.ok(r.stats.iceCaution > 0 && r.stats.iceDanger === 0, '서리는 경사여도 주의까지만');
  const snow = { ...dry, recentSnowCm: 3 };
  assert.ok(analyzeRoute(route, { ...base, weather: snow }).stats.iceDanger > 0, '눈 온 뒤 그늘 경사는 위험');
});

test('결빙: 지하·실내 구간은 경사가 있어도 결빙 아님', () => {
  const route = { coords: [proj.toLatLng(-20, 0), proj.toLatLng(20, 0)], distance: 40, duration: 30, segIndoor: [true] };
  const sun = { altitude: 29, azimuth: 180 };
  const weather = { temp: -3, rh: 70, windMs: 4, windDir: 300, cloudCover: 20, recentPrecipMm: 6, recentSnowCm: 5, snowDepthCm: 3, minTemp24h: -7 };
  const r = analyzeRoute(route, { index, proj, weather, sun, sunsToday: [sun], indoorSegments: [], sampleStep: 10, slopeAt: () => 0.12 });
  assert.ok(r.samples.every((s) => s.indoor));
  assert.equal(r.stats.iceM, 0);
});
