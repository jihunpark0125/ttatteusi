import test from 'node:test';
import assert from 'node:assert/strict';
import { seoulManifest, seoulReady, seoulFeatures, tileRow, tileCol, GRID } from '../lib/seoultiles.mjs';
import { walkWay, spotKind, isBuilding } from '../lib/osmfeatures.mjs';

test('OSM 규칙: 보행로·건물·스팟 판정', () => {
  assert.equal(walkWay({ highway: 'motorway' }), null);
  assert.equal(walkWay({ highway: 'footway', foot: 'no' }), null);
  assert.equal(walkWay({ highway: 'footway', tunnel: 'yes' }).indoor, 1);
  assert.equal(walkWay({ highway: 'residential', tunnel: 'yes' }).indoor, 0, '차도 터널은 실내 아님');
  assert.equal(walkWay({ highway: 'primary', sidewalk: 'separate' }).skipNetwork, true);
  assert.equal(walkWay({ highway: 'primary' }).major, 1);
  assert.equal(isBuilding({ building: 'roof' }), false);
  assert.equal(isBuilding({ building: 'yes', layer: '-1' }), false);
  assert.equal(spotKind({ shop: 'convenience' }), null, '24시간이 아닌 편의점은 제외');
  assert.equal(spotKind({ shop: 'convenience', opening_hours: '24/7' }), 'store24');
});

test('타일 좌표: 서울시청이 격자 안에 있다', () => {
  const r = tileRow(37.5663), c = tileCol(126.9779);
  assert.ok(r >= 0 && r < GRID.ROWS && c >= 0 && c < GRID.COLS);
  assert.equal(seoulReady([37.56, 126.97, 37.58, 126.99]), !!seoulManifest());
});

test('서울 사전 구축 데이터: 시청 주변 건물·보행로·지하철 출입구가 들어 있다', { skip: !seoulManifest() && '데이터 없음 (npm run build:seoul)' }, () => {
  const f = seoulFeatures([37.562, 126.973, 37.571, 126.984]);
  assert.ok(f.buildings.length > 200, `건물 ${f.buildings.length}`);
  assert.ok(f.ways.length > 200, `보행로 ${f.ways.length}`);
  assert.ok(f.spots.some((s) => s.kind === 'subway'), '시청역 출입구');
  assert.ok(f.buildings.every((b) => b.ring.length >= 3 && b.height > 0));
  // 중복 제거: 같은 건물이 여러 타일에 걸쳐도 한 번만
  const keys = new Set(f.buildings.map((b) => b.ring[0].join(',') + b.ring.length));
  assert.ok(keys.size > f.buildings.length * 0.98);
});
