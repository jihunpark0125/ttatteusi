// measure.mjs 결과 요약: node scripts/measure-report.mjs [파일]
import fs from 'node:fs';
const file = process.argv[2] || 'data/cache/' + fs.readdirSync('data/cache').filter((f) => f.startsWith('measure-')).sort().pop();
const R = JSON.parse(fs.readFileSync(file, 'utf8'));
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); if (!s.length) return NaN; const i = (s.length - 1) * p; return s[Math.floor(i)] + (s[Math.ceil(i)] - s[Math.floor(i)]) * (i % 1); };
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const pct = (x) => (isNaN(x) ? '-' : Math.round(x * 100) + '%');
const share = (a, f) => (a.length ? a.filter(f).length / a.length : NaN);
const dist = (a, f = pct) => `중앙값 ${f(q(a, 0.5))} (하위25% ${f(q(a, 0.25))} · 상위25% ${f(q(a, 0.75))}) · 평균 ${f(mean(a))}`;

console.log(`파일 ${file} · 조건 ${R.sim} · 출발 ${R.time} · 오류 ${R.errors.length}건`);
const W = R.walk;
const save = W.map((r) => (r.fastCold > 0 ? (r.fastCold - r.bestCold) / r.fastCold : 0));
console.log(`\n[① 도보 경로] ${W.length}쌍 (직선 ${Math.round(q(W.map((r) => r.dist), 0.5))}m 중앙값)`);
console.log(` 더 나은 길 없음: ${pct(share(W, (r) => r.noBetter))}`);
console.log(` 빠른 길 대비 추위 감소: ${dist(save)}`);
console.log(` 10% 이상 덜 추움: ${pct(share(save, (s) => s >= 0.1))} · 20% 이상: ${pct(share(save, (s) => s >= 0.2))}`);
const better = W.filter((r) => !r.noBetter);
if (better.length) console.log(` (대안이 있을 때) 감소 ${dist(better.map((r) => (r.fastCold - r.bestCold) / r.fastCold))} · 추가 시간 중앙값 ${q(better.map((r) => r.bestMin - r.fastMin), 0.5).toFixed(1)}분`);

console.log(`\n[③ 지하·실내 연결]`);
const ind = W.filter((r) => r.bestIndoor >= 0.2);
console.log(` 추천 길의 20% 이상이 실내인 쌍: ${ind.length}/${W.length}`);
if (ind.length) console.log(`  그 쌍들의 추위 감소: ${dist(ind.map((r) => (r.fastCold - r.bestCold) / r.fastCold))} · 실내 비율 빠른 길 ${pct(mean(ind.map((r) => r.fastIndoor)))} → 추천 ${pct(mean(ind.map((r) => r.bestIndoor)))}`);

const T = R.transit;
console.log(`\n[④ 대중교통 선택지 비교] ${T.length}쌍 (직선 ${(q(T.map((r) => r.dist), 0.5) / 1000).toFixed(1)}km 중앙값)`);
console.log(` 같은 출발·도착 안에서 가장 추운 경로 대비 가장 덜 추운 경로: ${dist(T.map((r) => (r.coldRange[1] > 0 ? (r.coldRange[1] - r.coldRange[0]) / r.coldRange[1] : 0)))}`);
const tsave = T.map((r) => (r.fastCold > 0 ? (r.fastCold - r.bestCold) / r.fastCold : 0));
console.log(` 가장 빠른 경로 대비 추천 경로: 추위 감소 ${dist(tsave)} · 추천이 빠른 것과 다름 ${pct(share(T, (r) => r.bestCold !== r.fastCold))} · 추가 시간 중앙값 ${q(T.map((r) => r.bestMin - r.fastMin), 0.5).toFixed(1)}분`);

const BW = T.flatMap((r) => r.busWaits);
console.log(`\n[② 버스 정류장 대기] 버스 대기 ${BW.length}건 (출근 시간 · 대기 5분 추정)`);
const kinds = {};
for (const w of BW) kinds[w.advice || '안내 없음'] = (kinds[w.advice || '안내 없음'] || 0) + 1;
console.log(' 안내 종류:', Object.entries(kinds).map(([k, v]) => `${k} ${v}건(${pct(v / BW.length)})`).join(' · '));
const adv = BW.filter((w) => w.advice && w.noAdvice > 0);
if (adv.length) console.log(` 안내가 있을 때 그 대기의 추위 감소: ${dist(adv.map((w) => (w.noAdvice - w.cold) / w.noAdvice))}`);
const parts = T.flatMap((r) => r.parts).filter((p) => p.wait > 0);
console.log(` 버스 경로에서 정류장 대기가 차지하는 추위 비중: ${dist(parts.map((p) => p.wait / (p.wait + p.walk)))}`);

if (W.length && W[0].fastIceM != null) {
  console.log(`
[⑤ 빙판길] 도보 ${W.length}쌍`);
  console.log(` 빠른 길에 결빙 구간이 있는 비율: ${pct(share(W, (r) => r.fastIceM > 0))} · 위험 구간까지 있는 비율: ${pct(share(W, (r) => r.fastIceDangerM > 0))}`);
  const withIce = W.filter((r) => r.fastIceM > 0);
  if (withIce.length) {
    console.log(` (결빙 있을 때) 빠른 길 결빙 길이 중앙값 ${Math.round(q(withIce.map((r) => r.fastIceM), 0.5))}m, 경로 길이의 ${pct(q(withIce.map((r) => r.fastIceM / r.distM), 0.5))}`);
    console.log(` 추천 길이 결빙을 줄인 비율: ${pct(share(withIce, (r) => r.bestIceM < r.fastIceM))} · 위험 구간을 줄인 비율: ${pct(share(withIce, (r) => r.bestIceDangerM < r.fastIceDangerM))}`);
  }
}
