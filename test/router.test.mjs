import test from 'node:test';
import assert from 'node:assert/strict';
import { makeProjector, buildBuildingIndex } from '../public/lib/analysis.js';
import { estimateRadiation } from '../public/lib/thermal.js';
import { buildGraph, warmRoutes } from '../lib/router.mjs';

const proj = makeProjector(37.56, 126.98);
const ll = (x, y) => proj.toLatLng(x, y);
const box = (x0, y0, x1, y1, h) => ({ ring: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => ll(x, y)), height: h });
const yOf = ([la, ln]) => proj.toXY(la, ln)[1];
// A(0,0) → B(200,0), 건물: x 20~180, y 10~30, 높이 30m (길 y=0 바로 북쪽)
const index = buildBuildingIndex([box(20, 10, 180, 30, 30)], proj);
const night = { altitude: -10, azimuth: 0 };
const cond = (weather, sun = night) => ({ index, weather, sunAt: () => sun, radAt: (s) => estimateRadiation(s.altitude, 0) });
const best = (cands) => cands.filter((c) => c.kind !== 'fast').sort((a, b) => a.coldEst - b.coldEst)[0];

// 긴 블록: 건물 x 20~580, y 10~30, 높이 30m — 길 y=0(건물 남쪽), y=40(건물 북쪽), 양 끝 x=0·600 연결로 40m
const longIndex = buildBuildingIndex([box(20, 10, 580, 30, 30)], proj);
const blockWays = [
  { pts: [ll(0, 0), ll(150, 0), ll(300, 0), ll(450, 0), ll(600, 0)] },
  { pts: [ll(0, 40), ll(150, 40), ll(300, 40), ll(450, 40), ll(600, 40)] },
  { pts: [ll(0, 0), ll(0, 40)] },
  { pts: [ll(600, 0), ll(600, 40)] },
];
const condLong = (weather, sun = night) => ({ index: longIndex, weather, sunAt: () => sun, radAt: (s) => estimateRadiation(s.altitude, 0) });

test('바람: 남풍 강한 밤엔 건물 북쪽 골목(바람 그늘)으로 조금 돌아가는 길이 덜 춥다', () => {
  const g = buildGraph(blockWays, proj);
  // 출발 (0,0) → 도착 (600,0): 빠른 길은 바람 맞는 y=0, 따뜻한 길은 y=40 골목 (+13%)
  const { candidates } = warmRoutes(g, proj, ll(0, 0), ll(600, 0), condLong({ temp: -8, rh: 50, windMs: 7, windDir: 180 }), 0.5);
  const fast = candidates[0], warm = best(candidates);
  assert.ok(fast.coords.every((c) => Math.abs(yOf(c)) < 1), '빠른 길은 대로 y=0');
  assert.ok(warm, '따뜻한 후보가 있어야 함');
  assert.ok(warm.coords.some((c) => Math.abs(yOf(c) - 40) < 1), '골목(y=40)을 지남');
  assert.ok(warm.coldEst < fast.coldEst * 0.9, `추위 ${warm.coldEst.toFixed(1)} vs ${fast.coldEst.toFixed(1)}`);
});

test('햇볕: 바람 약한 겨울 한낮엔 건물 그늘 길(북쪽) 대신 양지 길(남쪽)로 돌아간다', () => {
  const g = buildGraph(blockWays, proj);
  const noon = { altitude: 29, azimuth: 180 }; // 그림자 길이 30/tan29° ≈ 54m → y=40 은 그늘
  const { candidates } = warmRoutes(g, proj, ll(0, 40), ll(600, 40), condLong({ temp: -3, rh: 50, windMs: 1, windDir: 0 }, noon), 0.5);
  const fast = candidates[0], warm = best(candidates);
  assert.ok(fast.coords.every((c) => Math.abs(yOf(c) - 40) < 1), '빠른 길은 그늘진 y=40');
  assert.ok(warm && warm.coords.some((c) => Math.abs(yOf(c)) < 1), '따뜻한 길은 양지 y=0');
  assert.ok(warm.coldEst < fast.coldEst * 0.6, `추위 ${warm.coldEst.toFixed(1)} vs ${fast.coldEst.toFixed(1)}`);
});

test('돌아가는 거리가 너무 길면(짧은 블록) 바람 그늘 골목이라도 더 춥다 → 후보 이득 없음', () => {
  const ways = [
    { pts: [ll(0, 0), ll(100, 0), ll(200, 0)] },
    { pts: [ll(0, 0), ll(0, 40), ll(100, 40), ll(200, 40), ll(200, 0)] }, // +40%, 노출된 연결로 80m
  ];
  const g = buildGraph(ways, proj);
  const { candidates } = warmRoutes(g, proj, ll(0, 0), ll(200, 0), cond({ temp: -8, rh: 50, windMs: 7, windDir: 180 }), 0.5);
  assert.ok(candidates.slice(1).every((c) => c.coldEst >= candidates[0].coldEst * 0.95));
});

test('우회 허용 한도를 넘는 길은 후보에서 빠진다', () => {
  const ways = [
    { pts: [ll(0, 0), ll(100, 0), ll(200, 0)] },
    { pts: [ll(0, 0), ll(0, 40), ll(100, 40), ll(200, 40), ll(200, 0)] }, // +40%
  ];
  const g = buildGraph(ways, proj);
  const { candidates } = warmRoutes(g, proj, ll(0, 0), ll(200, 0), cond({ temp: -8, rh: 50, windMs: 7, windDir: 180 }), 0.1);
  assert.equal(candidates.length, 1);
});

test('지하 통로는 추위 0으로 계산되어 따뜻한 후보가 된다', () => {
  const ways = [
    { pts: [ll(0, 0), ll(200, 0)] },
    { pts: [ll(0, 0), ll(0, -20), ll(200, -20), ll(200, 0)], indoor: 1 },
  ];
  const g = buildGraph(ways, proj);
  const { candidates } = warmRoutes(g, proj, ll(0, 0), ll(200, 0), { index: null, weather: { temp: -8, rh: 50, windMs: 7, windDir: 180 }, sunAt: () => night, radAt: () => ({ ghi: 0, dni: 0, dhi: 0 }) }, 0.5);
  const warm = best(candidates);
  assert.ok(warm && warm.indoorLen > 150 && warm.coldEst < candidates[0].coldEst * 0.5);
  assert.ok(warm.segIndoor.some(Boolean));
});

test('따뜻한 날(추위 0)에는 돌아가는 후보가 의미 없다', () => {
  const ways = [
    { pts: [ll(0, 0), ll(100, 0), ll(200, 0)] },
    { pts: [ll(0, 0), ll(0, 40), ll(100, 40), ll(200, 40), ll(200, 0)] },
  ];
  const g = buildGraph(ways, proj);
  const { candidates } = warmRoutes(g, proj, ll(0, 0), ll(200, 0), cond({ temp: 20, rh: 50, windMs: 2, windDir: 180 }), 0.5);
  assert.equal(candidates[0].coldEst, 0);
  assert.ok(candidates.slice(1).every((c) => c.coldEst === 0));
});
