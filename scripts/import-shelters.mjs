// 공공데이터 파일(CSV·XLSX: 스마트쉼터, 온열의자, 한파쉼터 등)을 data/shelters.json 으로 변환·병합합니다.
// 사용법: node scripts/import-shelters.mjs <파일.csv|파일.xlsx> --type 스마트쉼터 [--replace]
// - CSV 는 UTF-8 / CP949(EUC-KR) 자동 판별, XLSX 는 첫 번째 시트
// - 위도·경도·이름·주소·운영시간 열을 열 이름으로 자동 추정
// - 좌표 열이 없으면 주소(+ 시설명)를 카카오 로컬 API로 좌표 변환 (.env 의 KAKAO_REST_KEY 필요)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readXlsx } from '../lib/xlsx.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const ti = args.indexOf('--type');
const type = ti >= 0 && args[ti + 1] ? args[ti + 1] : '온열의자';
const file = args.find((a, i) => !a.startsWith('--') && !(ti >= 0 && i === ti + 1));
if (!file) { console.error('사용법: node scripts/import-shelters.mjs <파일.csv|파일.xlsx> --type 스마트쉼터'); process.exit(1); }

function parseCsv(s) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim()));
}

const buf = fs.readFileSync(file);
let table;
if (/\.xlsx$/i.test(file)) table = readXlsx(buf);
else {
  let text = new TextDecoder('utf-8').decode(buf);
  if (text.includes('�')) text = new TextDecoder('euc-kr').decode(buf);
  table = parseCsv(text.replace(/^﻿/, ''));
}
// 제목 줄이 위에 몇 줄 있는 파일 대비: 이름/주소 열이 보이는 첫 줄을 헤더로
const hIdx = table.findIndex((r) => r.some((h) => /시설명|쉼터명|명칭|주소|설치장소|위도|경도/.test(h)));
if (hIdx < 0) { console.error('헤더 줄을 찾지 못했습니다:', table.slice(0, 3)); process.exit(1); }
const header = table[hIdx].map((h) => h.trim()), rows = table.slice(hIdx + 1);
const find = (re) => header.findIndex((h) => re.test(h));
const col = {
  lat: find(/위도|latitude|^lat$/i), lng: find(/경도|longitude|^lon|^lng$/i),
  name: find(/쉼터명|시설명|명칭|장소명|이름|name/i), place: find(/설치장소|설치위치|위치/),
  gu: find(/시군구|자치구|구명/), address: find(/도로명주소|상세주소|주소|소재지|address/i),
  hours: find(/운영시간|이용시간|개방시간|hours/i),
};
console.log('열 인식:', Object.fromEntries(Object.entries(col).map(([k, i]) => [k, i >= 0 ? header[i] : '-'])));

function loadEnvKey(name) {
  try { return (fs.readFileSync(path.join(ROOT, '.env'), 'utf8').match(new RegExp(`^${name}=(.*)$`, 'm')) || [])[1]?.trim() || ''; } catch { return ''; }
}
const KAKAO = process.env.KAKAO_REST_KEY || loadEnvKey('KAKAO_REST_KEY');
const SEOUL = { s: 37.413, n: 37.715, w: 126.734, e: 127.27 };
async function kakao(url) {
  const r = await fetch(url, { headers: { Authorization: `KakaoAK ${KAKAO}` } });
  if (!r.ok) throw new Error('카카오 ' + r.status);
  return (await r.json()).documents || [];
}
// 설치장소 글에서 정류소 번호·괄호를 걷어낸 검색어 (예: "용산역광장앞(03-258)" → "용산역광장앞")
const cleanPlace = (s) => s.replace(/\(?\b\d{2}-?\d{3}\b\)?/g, ' ').replace(/[()]/g, ' ').replace(/버스\s*정류[소장]/g, ' ').replace(/[.·]/g, ' ').replace(/\s+/g, ' ').trim();
async function geocode(addr, place, gu) {
  const inSeoul = (d) => +d.y > SEOUL.s && +d.y < SEOUL.n && +d.x > SEOUL.w && +d.x < SEOUL.e;
  if (addr) {
    const a = (await kakao(`https://dapi.kakao.com/v2/local/search/address.json?size=1&query=${encodeURIComponent(addr)}`)).filter(inSeoul)[0];
    if (a) return { lat: +a.y, lng: +a.x, how: '주소' };
  }
  // 주소로 못 찾으면 설치장소(정류장 이름)로: "OO 버스정류장" → "OO"
  const base = cleanPlace(place || '');
  for (const q of [base && `${base} 버스정류장`, base, gu && base && `${gu} ${base}`].filter(Boolean)) {
    const k = (await kakao(`https://dapi.kakao.com/v2/local/search/keyword.json?size=1&query=${encodeURIComponent(q)}`)).filter(inSeoul)[0];
    if (k) return { lat: +k.y, lng: +k.x, how: '키워드' };
  }
  return null;
}

const items = [], failed = [];
for (const r of rows) {
  const v = (i) => { const s = i >= 0 ? String(r[i] ?? '').replace(/\s+/g, ' ').trim() : ''; return s === '-' ? '' : s; };
  const name = [v(col.name), v(col.place)].filter(Boolean).join(' ') || type;
  let lat = Number(v(col.lat)), lng = Number(v(col.lng));
  if (!(lat > 33 && lat < 39 && lng > 124 && lng < 132)) {
    if (!KAKAO) { failed.push(name + ' (좌표 없음, KAKAO_REST_KEY 필요)'); continue; }
    const gu = v(col.gu), a0 = v(col.address);
    // "강남구 도산대로 125"처럼 시 이름이 빠진 주소는 "서울 "을 붙임
    const addr = /^서울/.test(a0) ? a0 : [gu && !a0.includes(gu) ? '서울 ' + gu : '서울', a0].filter(Boolean).join(' ');
    const g = await geocode(addr, v(col.place) || v(col.name), gu).catch(() => null);
    if (!g) { failed.push(name + ' / ' + addr); continue; }
    lat = g.lat; lng = g.lng;
  }
  items.push({ type, name, lat, lng, ...(v(col.address) ? { address: v(col.address) } : {}), ...(v(col.hours) ? { hours: v(col.hours) } : {}), source: path.basename(file) });
}

const out = path.join(ROOT, 'data', 'shelters.json');
const prev = args.includes('--replace') || !fs.existsSync(out) ? [] : JSON.parse(fs.readFileSync(out, 'utf8'));
const kept = prev.filter((p) => p.source !== path.basename(file));
fs.writeFileSync(out, JSON.stringify([...kept, ...items], null, 1));
console.log(`${items.length}건 가져옴 · 좌표 못 찾음 ${failed.length}건 → data/shelters.json 총 ${kept.length + items.length}건`);
if (failed.length) console.log('좌표 못 찾은 항목(최대 10):\n  ' + failed.slice(0, 10).join('\n  '));
