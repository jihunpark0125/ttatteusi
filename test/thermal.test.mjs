import test from 'node:test';
import assert from 'node:assert/strict';
import { utci, coldStressLevel } from '../public/lib/utci.js';
import { meanRadiantTemp, estimateRadiation, feelTemp, coldScore, projectedAreaFactor } from '../public/lib/thermal.js';

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a.toFixed(2)} ≉ ${b} (±${tol})`);

test('UTCI: pythermalcomfort 문서 예시값과 일치', () => {
  near(utci(25, 25, 1.0, 50), 24.6, 0.05);
  near(utci(40, 25, 1.0, 50), 40.4, 0.05);
});

test('UTCI: 바람이 셀수록 더 춥다 (겨울)', () => {
  const calm = utci(-5, -5, 1, 60), windy = utci(-5, -5, 6, 60), gale = utci(-5, -5, 12, 60);
  assert.ok(calm > windy && windy > gale, `${calm} > ${windy} > ${gale}`);
  assert.ok(calm - windy > 5, '1m/s → 6m/s 이면 체감이 5°C 이상 떨어져야');
});

test('UTCI: 추위 단계 구간', () => {
  assert.equal(coldStressLevel(10).label, '쾌적');
  assert.equal(coldStressLevel(-5).label, '중간 추위');
  assert.equal(coldStressLevel(-20).label, '강한 추위');
});

test('햇볕: 맑은 겨울 한낮 양지는 그늘보다 평균복사온도가 크게 높고 UTCI도 따뜻하다', () => {
  const rad = estimateRadiation(30, 0); // 서울 동지 정오 무렵, 맑음
  assert.ok(rad.dni > 500 && rad.dhi > 0, JSON.stringify(rad));
  const sunT = meanRadiantTemp(-3, 30, rad, 1), shadeT = meanRadiantTemp(-3, 30, rad, 0);
  assert.ok(sunT - shadeT > 20, `Tmrt 양지 ${sunT.toFixed(1)} vs 그늘 ${shadeT.toFixed(1)}`);
  const base = { ta: -3, rh: 50, windMs10: 3, altDeg: 30, rad, skyView: 0.8 };
  const dU = feelTemp({ ...base, sunFrac: 1 }) - feelTemp({ ...base, sunFrac: 0 });
  assert.ok(dU > 3 && dU < 15, `양지-그늘 UTCI 차이 ${dU.toFixed(1)}°C`);
});

test('햇볕: 밤이면 복사 보정 없음, 흐리면 직달일사 감소', () => {
  assert.equal(meanRadiantTemp(-3, -5, { ghi: 0, dni: 0, dhi: 0 }, 1), -3);
  assert.deepEqual(estimateRadiation(-1, 0), { ghi: 0, dni: 0, dhi: 0 });
  assert.ok(estimateRadiation(30, 90).dni < estimateRadiation(30, 10).dni);
  assert.ok(projectedAreaFactor(10) > projectedAreaFactor(60), '해가 낮을수록 몸에 받는 면적이 큼');
});

test('추위 점수: 9°C 이상은 0, 서서 기다리면 더 크고, 실내는 0', () => {
  assert.equal(coldScore(12, 10), 0);
  assert.equal(coldScore(-1, 10, 'walk'), 100);         // (9 - -1) × 10분
  assert.equal(coldScore(-1, 10, 'stand'), 150);
  assert.equal(coldScore(-1, 10, 'heatedSeat'), 50);
  assert.equal(coldScore(-20, 10, 'indoor'), 0);
});
