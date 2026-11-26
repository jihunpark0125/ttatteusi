// 따뜨시 경로 엔진 — 보행 도로망 그래프에서 "추위 점수"를 비용으로 빠른 길 / 따뜻한 길을 새로 만듭니다.
//
// 구간 비용 = 걷는 시간 × (1 + λ × 추위/10)
//   추위 = max(0, 9°C − UTCI)   (UTCI: 기온·습도·건물로 보정한 바람·햇볕(그늘 여부)·하늘 보이는 비율)
//   λ = 0 이면 빠른 길, 클수록 추위를 피함 → 여러 λ로 돌려 후보를 만들고 최종 선택은 서버에서 정밀 분석값으로.
//
// 바람·그늘·UTCI 는 탐색이 실제로 들른 길만 계산해 기억(지연 계산)하고,
// 그늘은 15분 단위로 해 위치를 바꿔 '그 길에 도착하는 시각'의 값을 씁니다.
import { localWindFactor, isShaded, PED } from '../public/lib/analysis.js';
import { meanRadiantTemp, COMFORT_UTCI } from '../public/lib/thermal.js';
import { utci } from '../public/lib/utci.js';

export const WALK_MS = 1.15;      // 평균 보행 속도 (m/s) ≈ 4.1km/h
const STEPS_SLOW = 1.4;           // 계단은 40% 느리게
const MAJOR_PENALTY = 1.25;       // 간선도로 차도 중심선은 탐색 비용 25% 가산 (횡단보도 정보 불완전)
const COVERED_WIND = 0.5;         // 아케이드·지붕 있는 길은 바람 절반
const SAMPLE_M = 15;              // 길 위 계산 지점 간격
const COLD_REF = 10;              // λ=1: 추위 10(UTCI −1°C)인 길은 시간 2배로 취급
const LAMBDAS = [0.5, 1, 2, 4, 8, 16];
const BUCKET_MIN = 15;            // 도착 시각 구간 (분)
const F_INDOOR = 1, F_COVERED = 2;

// ───────────── 그래프 (날씨와 무관한 도로망 구조) ─────────────
// ways: [{ pts:[[lat,lng]...], indoor, steps, covered, major }]
// extraLines: TMAP 경로 등 — OSM에 빠진 횡단보도·연결로를 메우기 위해 12m 안의 기존 노드에 붙여 합침
export function buildGraph(ways, proj, extraLines = []) {
  const nx = [], ny = [], nlat = [], nlng = [], ids = new Map();
  const nid = (lat, lng) => {
    const k = lat.toFixed(6) + ',' + lng.toFixed(6);
    let i = ids.get(k);
    if (i === undefined) { i = nx.length; ids.set(k, i); const [x, y] = proj.toXY(lat, lng); nx.push(x); ny.push(y); nlat.push(lat); nlng.push(lng); }
    return i;
  };
  const snapOrNew = (lat, lng) => {
    const [x, y] = proj.toXY(lat, lng);
    let bi = -1, bd = 12;
    for (let i = 0; i < nx.length; i++) { const d = Math.hypot(nx[i] - x, ny[i] - y); if (d < bd) { bd = d; bi = i; } }
    return bi >= 0 ? bi : nid(lat, lng);
  };
  const lines = ways.map((w) => ({ w, ids: w.pts.map((p) => nid(...p)) }));
  for (const pts of extraLines) lines.push({ w: { indoor: 0 }, ids: pts.map((p) => snapOrNew(...p)) });

  const ea = [], eb = [], elen = [], etime = [], ectime = [], eflag = [], es0 = [], esN = [], sx = [], sy = [], sb = [];
  for (const { w, ids: li } of lines) {
    for (let i = 1; i < li.length; i++) {
      const a = li[i - 1], b = li[i];
      if (a === b) continue;
      const dx = nx[b] - nx[a], dy = ny[b] - ny[a], len = Math.hypot(dx, dy);
      const time = (len / WALK_MS) * (w.steps ? STEPS_SLOW : 1);
      ea.push(a); eb.push(b); elen.push(len); etime.push(time); ectime.push(time * (w.major ? MAJOR_PENALTY : 1));
      eflag.push((w.indoor ? F_INDOOR : 0) | (w.covered ? F_COVERED : 0));
      const n = Math.max(1, Math.round(len / SAMPLE_M)), bearing = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
      es0.push(sx.length); esN.push(n);
      for (let k = 0; k < n; k++) { const t = (k + 0.5) / n; sx.push(nx[a] + dx * t); sy.push(ny[a] + dy * t); sb.push(bearing); }
    }
  }
  const N = nx.length, E = ea.length;
  // 인접 리스트 (CSR)
  const deg = new Int32Array(N + 1);
  for (let e = 0; e < E; e++) { deg[ea[e] + 1]++; deg[eb[e] + 1]++; }
  for (let i = 0; i < N; i++) deg[i + 1] += deg[i];
  const adj = new Int32Array(2 * E), fill = deg.slice(0, N);
  for (let e = 0; e < E; e++) { adj[fill[ea[e]]++] = e; adj[fill[eb[e]]++] = e; }

  // 가장 큰 연결 덩어리 (출발·도착은 여기에만 연결)
  const comp = new Int32Array(N).fill(-1);
  let main = -1, mainSize = 0;
  for (let s = 0, c = 0; s < N; s++) {
    if (comp[s] !== -1) continue;
    let size = 0; const st = [s]; comp[s] = c;
    while (st.length) {
      const u = st.pop(); size++;
      for (let k = deg[u]; k < deg[u + 1]; k++) { const e = adj[k], v = ea[e] === u ? eb[e] : ea[e]; if (comp[v] === -1) { comp[v] = c; st.push(v); } }
    }
    if (size > mainSize) { mainSize = size; main = c; }
    c++;
  }
  return {
    N, E, nx: Float64Array.from(nx), ny: Float64Array.from(ny), nlat, nlng,
    ea: Int32Array.from(ea), eb: Int32Array.from(eb), elen: Float32Array.from(elen), etime: Float32Array.from(etime),
    ectime: Float32Array.from(ectime), eflag: Uint8Array.from(eflag), es0: Int32Array.from(es0), esN: Int32Array.from(esN),
    sx: Float64Array.from(sx), sy: Float64Array.from(sy), sb: Float32Array.from(sb),
    deg, adj, comp, main, windCache: new Map(), shadeCache: new Map(),
  };
}

// ───────────── 구간별 미기후 (지연 계산 + 기억) ─────────────
function windTable(g, index, windDir) {
  const key = Math.round(windDir / 22.5) % 16;
  if (!g.windCache.has(key)) g.windCache.set(key, { wf: new Float32Array(g.E).fill(NaN), sky: new Float32Array(g.E) });
  const c = g.windCache.get(key);
  const ensure = (e) => {
    if (!Number.isNaN(c.wf[e])) return;
    let f = 0, walled = 0;
    for (let k = 0, s = g.es0[e]; k < g.esN[e]; k++, s++) {
      const w = localWindFactor(index, g.sx[s], g.sy[s], g.sb[s], key * 22.5);
      f += w.factor; walled += w.walled ? 1 : 0;
    }
    c.wf[e] = (f / g.esN[e]) * (g.eflag[e] & F_COVERED ? COVERED_WIND : 1);
    c.sky[e] = walled / g.esN[e] >= 0.5 ? 0.5 : 0.8;
  };
  return { c, ensure };
}
function shadeTable(g, index, sun) {
  const key = `${Math.round(sun.azimuth / 2)}:${Math.round(sun.altitude)}`;
  if (!g.shadeCache.has(key)) g.shadeCache.set(key, new Float32Array(g.E).fill(NaN));
  const t = g.shadeCache.get(key);
  const ensure = (e) => {
    if (!Number.isNaN(t[e])) return;
    if (sun.altitude <= 0) { t[e] = 0; return; }
    let lit = 0;
    for (let k = 0, s = g.es0[e]; k < g.esN[e]; k++, s++) {
      const sh = isShaded(index, g.sx[s], g.sy[s], sun);
      lit += sh === false ? 1 : sh === null ? 0.5 : 0;
    }
    t[e] = lit / g.esN[e];
  };
  return { t, ensure };
}

// cond: { index, weather:{temp, rh, windMs, windDir}, sunAt(분) → {altitude, azimuth}, radAt(sun) → {ghi,dni,dhi} }
// 반환: bucket(경과 분) → (edge) → 분당 추위
function coldModel(g, cond, buckets) {
  const { index, weather: wx } = cond;
  const wind = windTable(g, index, wx.windDir);
  const per = [];
  for (let b = 0; b < buckets; b++) {
    const sun = cond.sunAt(b * BUCKET_MIN + BUCKET_MIN / 2);
    const rad = cond.radAt(sun);
    const useSun = sun.altitude > 2 && rad.dni > 30; // 밤·흐린 날은 그늘 계산 생략
    const shade = useSun ? shadeTable(g, index, sun) : null;
    const memo = new Float32Array(g.E).fill(NaN);
    const at = (e) => {
      if (!Number.isNaN(memo[e])) return memo[e];
      if (g.eflag[e] & F_INDOOR) return (memo[e] = 0);
      wind.ensure(e);
      let sunFrac = 0;
      if (shade) { shade.ensure(e); sunFrac = shade.t[e]; }
      const tmrt = meanRadiantTemp(wx.temp, sun.altitude, rad, sunFrac, wind.c.sky[e]);
      const u = utci(wx.temp, tmrt, wx.windMs * (wind.c.wf[e] / PED), wx.rh ?? 60);
      return (memo[e] = Math.max(0, COMFORT_UTCI - u));
    };
    // 출발·도착 접속 구간: 트인 길 평균 조건
    const tmrtOpen = meanRadiantTemp(wx.temp, sun.altitude, rad, useSun ? 0.5 : 0, 0.8);
    const connect = Math.max(0, COMFORT_UTCI - utci(wx.temp, tmrtOpen, wx.windMs, wx.rh ?? 60));
    per.push({ at, connect });
  }
  return per;
}

// ───────────── 탐색 ─────────────
class Heap {
  constructor() { this.k = []; this.v = []; }
  push(key, val) {
    const k = this.k, v = this.v; let i = k.length; k.push(key); v.push(val);
    while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, top = v[0], lastK = k.pop(), lastV = v.pop();
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1; if (c >= k.length) break;
        if (c + 1 < k.length && k[c + 1] < k[c]) c++;
        if (k[c] >= lastK) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lastK; v[i] = lastV;
    }
    return top;
  }
  get size() { return this.k.length; }
}

export function nearSet(g, x, y, R = 40) {
  const out = [];
  let bi = -1, bd = Infinity;
  for (let i = 0; i < g.N; i++) {
    if (g.comp[i] !== g.main) continue;
    const d = Math.hypot(g.nx[i] - x, g.ny[i] - y);
    if (d <= R) out.push({ i, d });
    if (d < bd) { bd = d; bi = i; }
  }
  if (!out.length && bi >= 0) out.push({ i: bi, d: bd });
  return out;
}

const bucketOf = (sec, B) => Math.min(B - 1, Math.floor(sec / 60 / BUCKET_MIN));

function search(g, S, D, lambda, cold, B) {
  const dist = new Float64Array(g.N).fill(Infinity), elapsed = new Float64Array(g.N);
  const prevE = new Int32Array(g.N).fill(-1);
  const h = new Heap();
  const w = lambda / COLD_REF;
  for (const s of S) {
    const t = s.d / WALK_MS, c = t * (1 + w * cold[0].connect);
    if (c < dist[s.i]) { dist[s.i] = c; elapsed[s.i] = t; h.push(c, s.i); }
  }
  const dstD = new Map(D.map((t) => [t.i, t.d]));
  let best = Infinity, end = -1;
  while (h.size) {
    const u = h.pop(), du = dist[u];
    if (du >= best) break;
    if (dstD.has(u)) {
      const t = dstD.get(u) / WALK_MS, tot = du + t * (1 + w * cold[bucketOf(elapsed[u], B)].connect);
      if (tot < best) { best = tot; end = u; }
    }
    const b = bucketOf(elapsed[u], B);
    for (let k = g.deg[u]; k < g.deg[u + 1]; k++) {
      const e = g.adj[k], v = g.ea[e] === u ? g.eb[e] : g.ea[e];
      const c = du + g.ectime[e] * (lambda ? 1 + w * cold[b].at(e) : 1);
      if (c < dist[v]) { dist[v] = c; elapsed[v] = elapsed[u] + g.etime[e]; prevE[v] = e; h.push(c, v); }
    }
  }
  if (end < 0) return null;
  const nodes = [end], edges = [];
  for (let u = end; prevE[u] >= 0;) { const e = prevE[u]; edges.push(e); u = g.ea[e] === u ? g.eb[e] : g.ea[e]; nodes.push(u); }
  nodes.reverse(); edges.reverse();
  return { nodes, edges, srcD: S.find((s) => s.i === nodes[0]).d, dstD: dstD.get(end) };
}

function summarize(g, r, from, to, cold, B) {
  const t0 = r.srcD / WALK_MS;
  let len = r.srcD + r.dstD, time = t0, coldEst = (t0 / 60) * cold[0].connect, indoorLen = 0;
  for (const e of r.edges) {
    const b = bucketOf(time, B);
    coldEst += (g.etime[e] / 60) * cold[b].at(e);
    len += g.elen[e]; time += g.etime[e];
    if (g.eflag[e] & F_INDOOR) indoorLen += g.elen[e];
  }
  const tEnd = r.dstD / WALK_MS;
  coldEst += (tEnd / 60) * cold[bucketOf(time, B)].connect;
  time += tEnd;
  return {
    coords: [from, ...r.nodes.map((i) => [g.nlat[i], g.nlng[i]]), to],
    segIndoor: [false, ...r.edges.map((e) => !!(g.eflag[e] & F_INDOOR)), false],
    distance: len, duration: time, coldEst, indoorLen, key: r.nodes.join(','),
  };
}

// 빠른 길 + 허용 범위(maxDetour) 안에서 추위가 적은 후보들 (최종 선택은 서버에서 정밀 분석 후)
export function warmRoutes(g, proj, from, to, cond, maxDetour) {
  const [fx, fy] = proj.toXY(...from), [tx, ty] = proj.toXY(...to);
  const S = nearSet(g, fx, fy), D = nearSet(g, tx, ty);
  if (!S.length || !D.length) throw new Error('보행 도로망을 찾지 못했습니다');
  if (Math.min(...S.map((s) => s.d)) > 250 || Math.min(...D.map((s) => s.d)) > 250) throw new Error('출발·도착 지점 근처에 보행 도로가 없습니다');
  const estMin = (Math.hypot(tx - fx, ty - fy) * 1.4) / WALK_MS / 60 * (1 + maxDetour);
  const B = Math.min(4, 1 + Math.floor(estMin / BUCKET_MIN));
  const cold = coldModel(g, cond, B);

  const run = (l) => { const r = search(g, S, D, l, cold, B); return r && { ...summarize(g, r, from, to, cold, B), lambda: l }; };
  const fastest = run(0);
  if (!fastest) throw new Error('출발지와 도착지가 보행 도로망에서 이어지지 않습니다');
  const cands = [];
  for (const l of LAMBDAS) { const r = run(l); if (r && r.key !== fastest.key && !cands.some((c) => c.key === r.key)) cands.push(r); }
  const allowed = cands.filter((c) => c.duration <= fastest.duration * (1 + maxDetour)).sort((a, b) => a.coldEst - b.coldEst);
  return {
    candidates: [{ ...fastest, kind: 'fast' }, ...allowed.slice(0, 4).map((c) => ({ ...c, kind: 'cand' }))],
    buckets: B,
  };
}
