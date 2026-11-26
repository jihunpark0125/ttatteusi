import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { epsg5186ToWgs84, parseHoursText } from '../lib/seoulshelters.mjs';
import { readXlsx } from '../lib/xlsx.mjs';
import { waitOptions } from '../lib/transit.mjs';
import { openStatus } from '../server.mjs';

test('EPSG:5186 → 위경도: 서울시 한파쉼터 API가 함께 준 값과 1m 이내', () => {
  // (XCRD, YCRD) ↔ (LAT, LOT) — 서울 열린데이터광장 TbGtnCwP 응답 (2026-11-26)
  const pairs = [[196984.445175, 554537.976702, 37.5904, 126.965856], [197408.156495, 553838.049771, 37.584095, 126.970656], [197401.758525, 553433.054365, 37.580446, 126.970585]];
  for (const [x, y, la, ln] of pairs) {
    const [a, b] = epsg5186ToWgs84(x, y);
    assert.ok(Math.hypot((a - la) * 110540, (b - ln) * 88000) < 1, `${a},${b} vs ${la},${ln}`);
  }
});

test('운영시간 글 해석', () => {
  assert.deepEqual(parseHoursText('10:00~20:00').wkdy, ['1000', '2000']);
  const h = parseHoursText('특보 시 연장(평일 09시 ~ 21시), 추가(주말·공휴일 10시 ~ 18시) 운영');
  assert.deepEqual(h.wkdy, ['0900', '2100']);
  assert.deepEqual(h.sat, ['1000', '1800']);
  assert.deepEqual(parseHoursText('24시간').sun, ['0000', '2400']);
  assert.equal(parseHoursText('공휴일 운영여부 : 미운영'), null);
});

test('기후동행쉼터 은행("평일 09:00~16:00")은 주말 휴무', () => {
  const wk = parseHoursText('평일 09:00~16:00');
  const bank = { week: { ...wk, sat: ['closed'], sun: ['closed'] } };
  assert.equal(openStatus(bank, new Date('2026-11-28T11:00:00+09:00')).open, false, '토요일');
  assert.equal(openStatus(bank, new Date('2026-11-30T11:00:00+09:00')).open, true, '월요일 11시');
  assert.equal(openStatus(bank, new Date('2026-11-30T17:00:00+09:00')).open, false, '월요일 17시');
  assert.equal(openStatus({ hours: '24시간' }, new Date('2026-11-29T03:00:00+09:00')).open, true);
});

test('운영 여부: 주말 정보 없음·휴무 처리', () => {
  const sat = new Date('2026-11-28T12:00:00+09:00'), mon = new Date('2026-11-30T12:00:00+09:00');
  assert.equal(openStatus({ week: { wkdy: ['0900', '1800'], sat: null, sun: null } }, sat).open, null);
  assert.equal(openStatus({ week: { wkdy: ['0900', '1800'], sat: ['closed'], sun: ['closed'] } }, sat).open, false);
  assert.equal(openStatus({ week: { wkdy: ['0900', '1800'], sat: null, sun: null } }, mon).open, true);
});

// 테스트용 최소 XLSX 만들기 (ZIP: sharedStrings + sheet1)
function makeXlsx(rows) {
  const strings = [], idx = new Map();
  const si = (s) => { if (!idx.has(s)) { idx.set(s, strings.length); strings.push(s); } return idx.get(s); };
  const col = (i) => String.fromCharCode(65 + i);
  const sheet = `<?xml version="1.0"?><worksheet><sheetData>${rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => (typeof v === 'number'
    ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${col(ci)}${ri + 1}" t="s"><v>${si(v)}</v></c>`)).join('')}</row>`).join('')}</sheetData></worksheet>`;
  const sst = `<?xml version="1.0"?><sst>${strings.map((s) => `<si><t>${s.replace(/&/g, '&amp;')}</t></si>`).join('')}</sst>`;
  const files = [['xl/sharedStrings.xml', sst], ['xl/worksheets/sheet1.xml', sheet]];
  const locals = [], centrals = []; let off = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text), comp = zlib.deflateRawSync(data), nm = Buffer.from(name), crc = zlib.crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, comp); centrals.push(ch, nm); off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(centrals), eo = Buffer.alloc(22);
  eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(files.length, 8); eo.writeUInt16LE(files.length, 10); eo.writeUInt32LE(cd.length, 12); eo.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eo]);
}

test('XLSX 읽기: 제목 줄·공유 문자열·숫자', () => {
  const buf = makeXlsx([['서울특별시 스마트쉼터 현황'], ['시군구', '시설명', '설치장소', '상세주소', '설치년도'], ['성동구', '스마트쉼터', '왕십리역', '서울 성동구 왕십리로 300', 2019]]);
  const rows = readXlsx(buf);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[1], ['시군구', '시설명', '설치장소', '상세주소', '설치년도']);
  assert.equal(rows[2][3], '서울 성동구 왕십리로 300');
  assert.equal(rows[2][4], '2019');
});

test('스마트쉼터: 좌표가 어긋나도 정류장 이름이 같으면(200m 안) 연결, 가까운 것 우선', () => {
  const stop = { name: '홍대입구역', lat: 37.5572, lng: 126.9245 };
  const off = (m) => 37.5572 + m / 110540;
  const { shelter } = waitOptions(stop, [
    { kind: 'shelter', name: '정류장 쉘터', lat: off(5), lng: 126.9245 },
    { kind: 'smartShelter', name: '스마트셸터 14-016 홍대입구역(중) 버스정류소', lat: off(150), lng: 126.9245 },
    { kind: 'smartShelter', name: '스마트셸터 14-015 홍대입구역(중) 버스정류소', lat: off(90), lng: 126.9245 },
    { kind: 'smartShelter', name: '스마트셸터 합정역(중) 버스정류소', lat: off(20), lng: 126.9245 + 0.01 },
  ]);
  assert.equal(shelter.name, '스마트셸터 14-015 홍대입구역(중) 버스정류소');
  const far = waitOptions({ name: '홍대입구역', lat: 37.5572, lng: 126.9245 }, [{ kind: 'smartShelter', name: '홍대입구역 스마트쉼터', lat: off(400), lng: 126.9245 }]);
  assert.equal(far.shelter, null, '200m 넘으면 같은 이름이라도 다른 정류장');
});

test('정류장 대기: 25m 안 스마트쉼터는 난방 쉘터, 기후동행쉼터는 실내 대기 후보', () => {
  const stop = { lat: 37.5653, lng: 126.9788 };
  const off = (m) => 37.5653 + m / 110540;
  const { shelter, indoor } = waitOptions(stop, [
    { kind: 'smartShelter', name: '스마트쉼터', lat: off(8), lng: 126.9788 },
    { kind: 'climateShelter', name: 'KT매장', lat: off(50), lng: 126.9788, open: true },
  ]);
  assert.equal(shelter.kind, 'smartShelter');
  assert.equal(indoor.kind, 'climateShelter');
});
