// 따뜨시 효과 측정: 서울 시가지에서 무작위 출발·도착 쌍을 뽑아 /api/plan 결과를 모음
// 사용: node scripts/measure.mjs --walk 40 --transit 25 --time 2026-11-27T08:30:00+09:00 --sim coldwave
// (서버가 켜져 있어야 함. 대중교통 쌍은 카카오 무료 한도를 씀)
import fs from 'node:fs';
import path from 'node:path';
import { seoulFeatures } from '../lib/seoultiles.mjs';
import { haversine } from '../public/lib/analysis.js';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const N_WALK = +arg('walk', 40), N_TRANSIT = +arg('transit', 25), TIME = arg('time', ''), SIM = arg('sim', 'coldwave');
const BASE = `http://localhost:${arg('port', 5173)}`;
let seed = +arg('seed', 20261126);
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

const BOX = { s: 37.45, n: 37.69, w: 126.80, e: 127.18 };
const DELAY = +arg('delay', 0); // 날씨 API 분당 한도 때문에 쌍 사이 대기 (ms)
// --area downtown: 지하 통로가 있는 도심(시청·을지로·종로, 강남, 잠실, 영등포·여의도, 고속터미널)에서 출발
const AREAS = { downtown: [[37.5658, 126.9800], [37.5700, 126.9920], [37.4990, 127.0280], [37.5133, 127.1000], [37.5160, 126.9070], [37.5050, 127.0050], [37.5210, 126.9250]] };
const AREA = AREAS[arg('area', '')] || null;
// 시가지: 반경 150m 안에 건물 20동 이상
function urban([lat, lng]) {
  const f = seoulFeatures([lat - 0.002, lng - 0.0025, lat + 0.002, lng + 0.0025]);
  let n = 0;
  for (const b of f.buildings) { const p = b.ring[0]; if (p && haversine([lat, lng], p) < 150 && ++n >= 20) return true; }
  return false;
}
function randomUrban() {
  if (AREA) for (let k = 0; k < 500; k++) { const c = AREA[Math.floor(rnd() * AREA.length)], r = 400 * Math.sqrt(rnd()), b = rnd() * 2 * Math.PI;
    const p = [c[0] + (r * Math.cos(b)) / 110540, c[1] + (r * Math.sin(b)) / 88200]; if (urban(p)) return p; }
  for (let k = 0; k < 500; k++) { const p = [BOX.s + rnd() * (BOX.n - BOX.s), BOX.w + rnd() * (BOX.e - BOX.w)]; if (urban(p)) return p; }
  throw new Error('시가지 지점을 못 찾음');
}
function destFrom(o, minM, maxM) {
  for (let k = 0; k < 200; k++) {
    const d = minM + rnd() * (maxM - minM), b = rnd() * 2 * Math.PI;
    const p = [o[0] + (d * Math.cos(b)) / 110540, o[1] + (d * Math.sin(b)) / (111320 * Math.cos((o[0] * Math.PI) / 180))];
    if (p[0] > BOX.s && p[0] < BOX.n && p[1] > BOX.w && p[1] < BOX.e && urban(p)) return p;
  }
  return null;
}
async function plan(from, to) {
  const q = new URLSearchParams({ from: from.join(','), to: to.join(','), sim: SIM });
  if (TIME) q.set('time', TIME);
  const r = await fetch(`${BASE}/api/plan?${q}`);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}
const indoorShare = (r) => (r.samples?.length ? r.samples.filter((s) => s.indoor).length / r.samples.length : 0);

const out = { time: TIME || 'now', sim: SIM, area: arg('area', 'random'), walk: [], transit: [], errors: [] };
const fix = (p) => p.map((v) => +v.toFixed(5));
async function run(kind, n, minM, maxM) {
  for (let i = 0; i < n; i++) {
    const o = randomUrban(), d = destFrom(o, minM, maxM);
    if (!d) { i--; continue; }
    if (DELAY) await new Promise((r) => setTimeout(r, DELAY));
    const t0 = Date.now();
    try {
      const j = await plan(o, d);
      const rec = { from: fix(o), to: fix(d), dist: Math.round(haversine(o, d)), ms: Date.now() - t0 };
      if (kind === 'walk') {
        const fast = j.routes.find((r) => r.fastest), best = j.routes[0];
        if (!fast) throw new Error('도보 경로 없음');
        Object.assign(rec, {
          fastCold: fast.stats.coldScore, bestCold: best.stats.coldScore, fastMin: fast.duration / 60, bestMin: best.duration / 60,
          noBetter: !!j.noBetter, fastIndoor: indoorShare(fast), bestIndoor: indoorShare(best), mode: j.mode,
          fastIceM: fast.stats.iceM, fastIceDangerM: fast.stats.iceDangerM, bestIceM: best.stats.iceM, bestIceDangerM: best.stats.iceDangerM, distM: fast.distance,
        });
      } else {
        const T = j.transit || [];
        if (!T.length) throw new Error('대중교통 없음: ' + (j.warnings || []).join(' '));
        const fast = T.find((r) => r.fastest) || T[0], best = T.find((r) => r.recommended) || T[0];
        const waits = T.flatMap((r) => r.segs.filter((s) => s.type === 'wait' && s.mode === 'BUS'));
        Object.assign(rec, {
          fastCold: fast.coldScore, bestCold: best.coldScore, fastMin: fast.duration / 60, bestMin: best.duration / 60,
          coldRange: [Math.min(...T.map((r) => r.coldScore)), Math.max(...T.map((r) => r.coldScore))],
          // 각 버스 대기: 안내대로 했을 때 vs 그냥 서서 기다렸을 때
          busWaits: waits.map((s) => ({ cold: s.cold, noAdvice: s.coldNoAdvice, advice: s.advice ? (s.advice.inShelter ? 'smartShelter' : s.advice.kind) : s.shelter ? 'shelter' : null })),
          // 대중교통 경로 하나 안에서 추위가 어디서 생기나
          parts: T.map((r) => ({ walk: r.segs.filter((s) => s.type === 'walk').reduce((a, s) => a + s.cold, 0), wait: r.segs.filter((s) => s.type === 'wait').reduce((a, s) => a + s.cold, 0) })),
        });
      }
      out[kind].push(rec);
      process.stdout.write(`${kind} ${out[kind].length}/${n} (${rec.ms}ms)\n`);
    } catch (e) { out.errors.push({ kind, from: fix(o), to: fix(d), error: e.message }); process.stdout.write(`${kind} 오류: ${e.message}\n`); }
  }
}
await run('walk', N_WALK, 500, 2000);
await run('transit', N_TRANSIT, 3000, 10000);
const file = path.join('data', 'cache', `measure-${arg('area', 'random')}-${Date.now()}.json`);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(out, null, 1));
console.log('저장:', file);
