import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseTransit, parseArrival, waitOptions } from '../lib/transit.mjs';

// 실제 TMAP 대중교통 응답(시청 → 강남역, 2026-11-26)을 2개 경로로 줄인 것
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/tmap-transit-cityhall-gangnam.json', import.meta.url), 'utf8'));

test('TMAP 대중교통 응답 해석: 구간·노선·좌표', () => {
  const its = parseTransit(fixture);
  assert.equal(its.length, 2);
  const bus = its[0];
  assert.deepEqual(bus.legs.map((l) => l.mode), ['WALK', 'BUS', 'WALK', 'BUS', 'WALK', 'BUS', 'WALK']);
  assert.equal(bus.legs[1].route, '472', '"간선:472" → "472"');
  assert.equal(bus.legs[1].routeType, '간선');
  assert.equal(bus.legs[1].start.name, '서울광장');
  assert.ok(bus.legs.every((l) => l.coords.length >= 2 && l.coords.every(([la, ln]) => la > 37 && la < 38 && ln > 126 && ln < 128)));
  assert.equal(bus.fare, 3200);
});

test('지하철 ↔ 지하철 사이 걷기는 역 안 환승(실내)으로 표시', () => {
  const sub = parseTransit(fixture)[1];
  assert.deepEqual(sub.legs.map((l) => l.mode), ['WALK', 'SUBWAY', 'WALK', 'SUBWAY', 'WALK', 'SUBWAY', 'WALK']);
  assert.equal(sub.legs[2].indoor, true);
  assert.equal(sub.legs[4].indoor, true);
  assert.ok(!sub.legs[0].indoor && !sub.legs[6].indoor, '처음·마지막 걷기는 바깥');
});

test('버스 정류소 방향 구분: 같은 이름이 양방향에 있으면 다음 정류소로 고른다', async () => {
  const { pickStop } = await import('../lib/transit.mjs');
  const items = [
    { stNm: 'A', staOrd: 1 }, { stNm: '서울광장', staOrd: 2, arrmsg1: '상행' }, { stNm: 'B', staOrd: 3 },
    { stNm: 'C', staOrd: 4 }, { stNm: '서울광장', staOrd: 5, arrmsg1: '하행' }, { stNm: 'A', staOrd: 6 },
  ];
  assert.equal(pickStop(items, '서울광장', 'B').arrmsg1, '상행');
  assert.equal(pickStop(items, '서울광장', 'A').arrmsg1, '하행');
  assert.equal(pickStop(items, '서울광장', null).arrmsg1, '상행', '다음 정류소를 모르면 첫 번째');
  assert.equal(pickStop(items, '없는정류장', 'A'), null);
});

test('버스 도착 메시지 해석', () => {
  assert.equal(parseArrival('3분12초후[2번째 전]'), 192);
  assert.equal(parseArrival('8분후[4번째 전]'), 480);
  assert.equal(parseArrival('곧 도착'), 30);
  assert.equal(parseArrival('운행종료'), null);
  assert.equal(parseArrival('출발대기'), null);
});

test('정류장 근처 기다릴 곳: 쉘터 25m, 실내 100m, 운영 안 하는 곳 제외', () => {
  const stop = { lat: 37.5653, lng: 126.9788 };
  const off = (m) => 37.5653 + m / 110540;
  const spots = [
    { kind: 'shelter', name: '정류장 쉘터', lat: off(10), lng: 126.9788 },
    { kind: 'store24', name: '먼 편의점', lat: off(150), lng: 126.9788, open: true },
    { kind: 'coldShelter', name: '닫힌 쉼터', lat: off(30), lng: 126.9788, open: false },
    { kind: 'store24', name: '가까운 편의점', lat: off(60), lng: 126.9788, open: true },
  ];
  const { shelter, indoor } = waitOptions(stop, spots);
  assert.equal(shelter.name, '정류장 쉘터');
  assert.equal(indoor.name, '가까운 편의점');
});

test('카카오 대중교통 응답 해석: 처음·마지막 걷기 추가, 환승 걷기 실내, 대체 노선', async () => {
  const { parseKakaoTransit } = await import('../lib/transit.mjs');
  const kj = JSON.parse(fs.readFileSync(new URL('./fixtures/kakao-transit-cityhall-gangnam.json', import.meta.url), 'utf8'));
  const from = [37.5663, 126.9779], to = [37.4979, 127.0276];
  const its = parseKakaoTransit(kj, from, to);
  assert.equal(its.length, 3);
  for (const it of its) {
    assert.equal(it.legs[0].mode, 'WALK'); assert.equal(it.legs.at(-1).mode, 'WALK');
    assert.deepEqual(it.legs[0].coords[0], from); assert.deepEqual(it.legs.at(-1).coords.at(-1), to);
    assert.ok(it.legs.every((l) => l.coords.every(([la, ln]) => la > 37 && la < 38 && ln > 126 && ln < 128)), '좌표는 [위도, 경도]');
    assert.ok(it.fare > 0);
  }
  const sub = its.find((it) => it.legs.filter((l) => l.mode === 'SUBWAY').length >= 2);
  assert.ok(sub.legs.filter((l) => l.mode === 'WALK' && l.indoor).length >= 1, '지하철 사이 환승 걷기는 실내');
  assert.ok(!sub.legs[0].indoor && !sub.legs.at(-1).indoor);
  const bus = its.find((it) => it.legs.some((l) => l.mode === 'BUS' && l.alts.length > 1));
  const b = bus.legs.find((l) => l.mode === 'BUS');
  assert.equal(b.route, b.alts[0]);
  assert.ok(b.start.name && b.nextStop, '방향 구분용 다음 정류소');
});

test('심야·새벽 버스는 운행 시간대에만', async () => {
  const { busRunsAt } = await import('../lib/transit.mjs');
  assert.equal(busRunsAt('N75(심야)', 15), false); assert.equal(busRunsAt('N75(심야)', 1), true);
  assert.equal(busRunsAt('새벽A741', 15), false); assert.equal(busRunsAt('새벽A741', 4), true);
  assert.equal(busRunsAt('472', 15), true);
  assert.equal(busRunsAt('서울10(평일 퇴근)', 8), false); assert.equal(busRunsAt('서울10(평일 퇴근)', 18), true);
});
