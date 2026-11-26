// .env 에 넣은 키로 실제 API를 한 번씩 호출해 연동 상태를 점검합니다.
// 사용법: npm run check   (키 값은 출력하지 않습니다)
import { KEYS, geocode, kmaNow, tmapRoute, coldShelters, openStatus } from '../server.mjs';

const CITY_HALL = [37.5663, 126.9779];
const GWANGHWAMUN = [37.5740, 126.9769];
const results = [];

async function check(name, hasKey, fn) {
  if (!hasKey) { results.push([name, '건너뜀', '.env 에 키가 비어 있음']); return; }
  const t = Date.now();
  try {
    const msg = await fn();
    results.push([name, '성공', `${msg} (${Date.now() - t}ms)`]);
  } catch (e) {
    results.push([name, '실패', hint(String(e.message || e))]);
  }
}

function hint(msg) {
  const tips = [
    [/SERVICE_KEY_IS_NOT_REGISTERED|SERVICE KEY IS NOT REGISTERED/i, '키가 등록되지 않음 → 공공데이터포털에서 활용신청 승인 여부 확인 (승인 후 반영까지 1~2시간 걸릴 수 있음)'],
    [/SERVICE_ACCESS_DENIED|ACCESS DENIED/i, '해당 API 활용신청이 안 되어 있음 → "기상청_단기예보 조회서비스" 활용신청'],
    [/NO_DATA|NODATA/i, '해당 시각 자료 없음 → 몇 분 뒤 재시도'],
    [/401|403|INVALID_API_KEY|appKey/i, '키가 틀렸거나 해당 상품 사용 신청이 안 됨 → 발급처 콘솔에서 확인'],
    [/KakaoAK|NotAuthorizedError|disabled/i, '카카오 앱에서 "카카오맵/로컬" 사용 설정 확인'],
  ];
  const t = tips.find(([re]) => re.test(msg));
  return msg.slice(0, 220) + (t ? `\n      ↳ ${t[1]}` : '');
}

await check('기상청 초단기실황', !!KEYS.kma, async () => {
  const w = await kmaNow(...CITY_HALL);
  if (!Number.isFinite(w.temp) || !Number.isFinite(w.windMs)) throw new Error('기온/풍속 값 없음: ' + JSON.stringify(w));
  return `서울시청 ${w.temp}°C, 바람 ${w.windMs}m/s (${w.windDir}°) · ${w.time}`;
});

await check('TMAP 보행자 경로', !!KEYS.tmap, async () => {
  const [r] = await tmapRoute([CITY_HALL, GWANGHWAMUN]);
  if (!r.coords.length) throw new Error('경로 좌표 없음');
  const [v] = await tmapRoute([CITY_HALL, [37.5700, 126.9800], GWANGHWAMUN]);
  return `시청→광화문 ${r.distance}m / ${Math.round(r.duration / 60)}분, 좌표 ${r.coords.length}개 · 경유지 경로 ${v.distance}m`;
});

await check('카카오 로컬 검색', !!KEYS.kakao, async () => {
  const list = await geocode('강남역');
  if (!list.length || list[0].source !== 'kakao') throw new Error('결과 없음');
  return `"강남역" → ${list[0].name} (${list[0].lat.toFixed(4)}, ${list[0].lng.toFixed(4)}) 외 ${list.length - 1}건`;
});

await check('한파쉼터(전국)', !!KEYS.safety, async () => {
  const list = await coldShelters([37.55, 126.96, 37.58, 127.00]); // 서울 도심
  if (!list.length) throw new Error('서울 도심에서 쉼터 0건 — 응답 형식 확인 필요');
  const open = list.filter((s) => openStatus(s, new Date()).open === true).length;
  return `서울 도심 ${list.length}곳, 지금 운영 중 ${open}곳 · 예) ${list[0].name} (${list[0].facility || '유형 없음'})`;
});

console.log('\n따뜨시 연동 점검\n');
for (const [name, status, msg] of results) {
  const mark = status === '성공' ? '✔' : status === '실패' ? '✖' : '–';
  console.log(`${mark} ${name.padEnd(12)} ${status}  ${msg}`);
}
console.log('');
process.exit(results.some((r) => r[1] === '실패') ? 1 : 0);
