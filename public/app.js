import { createMap, SEOUL } from '/map.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const inSeoul = (lat, lng) => lat >= SEOUL.south && lat <= SEOUL.north && lng >= SEOUL.west && lng <= SEOUL.east;

const EXAMPLES = [
  [{ name: '서울특별시청', lat: 37.5663, lng: 126.9779 }, { name: '광화문광장', lat: 37.5740, lng: 126.9769 }],
  [{ name: '강남역', lat: 37.4979, lng: 127.0276 }, { name: '역삼역', lat: 37.5006, lng: 127.0364 }],
  [{ name: '서울특별시청', lat: 37.5663, lng: 126.9779 }, { name: '을지로3가역', lat: 37.5660, lng: 126.9910 }], // 지하상가로 이어진 길
  [{ name: '여의도역', lat: 37.5216, lng: 126.9243 }, { name: 'IFC몰', lat: 37.5251, lng: 126.9259 }],
  [{ name: '서울특별시청', lat: 37.5663, lng: 126.9779 }, { name: '강남역', lat: 37.4979, lng: 127.0276 }],
];
const SPOT = {
  coldShelter: { t: '쉼', c: '#e5484d', label: '한파쉼터' },
  heated: { t: '온', c: '#e5484d', label: '온열의자' },
  smartShelter: { t: '스', c: '#e5484d', label: '스마트쉼터 (난방되는 정류장 쉼터)' },
  climateShelter: { t: '기', c: '#d9480f', label: '기후동행쉼터 (누구나 들어가 쉴 수 있는 매장·시설)' },
  subway: { t: 'M', c: '#1f6feb', label: '지하철 출입구' },
  store24: { t: '24', c: '#f59331', label: '24시간 편의점' },
  mall: { t: '몰', c: '#7b5cd6', label: '쇼핑몰 (실내)' },
  shelter: { t: '⌂', c: '#0e9aa7', label: '정류장 쉘터' },
};
const DIRS = ['북', '북북동', '북동', '동북동', '동', '동남동', '남동', '남남동', '남', '남남서', '남서', '서남서', '서', '서북서', '북서', '북북서'];
const dirName = (deg) => DIRS[Math.round(deg / 22.5) % 16];
const fmtMin = (s) => `${Math.max(1, Math.round(s / 60))}분`;
const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${m}m`);
// 체감 추위 단계 (UTCI 공식 구간): 0 쾌적(9°↑) · 1 약한 추위(0~9°) · 2 중간 추위(-13~0°) · 3 강한 추위(-13°↓)
const COLD_COLORS = ['#f59331', '#9fd3f2', '#4a90e2', '#1f3f8f'];
const coldLevel = (u) => (u >= 9 ? 0 : u >= 0 ? 1 : u >= -13 ? 2 : 3);
const coldColor = (u) => COLD_COLORS[coldLevel(u)];
const COLD_LABELS = ['따뜻해요', '약한 추위', '중간 추위', '강한 추위'];
const coldText = (u) => ['#c2620a', '#2f7fb8', '#2f6fd1', '#1f3f8f'][coldLevel(u)];
const windLevel = (ms) => (ms < 2 ? ['약함', '#e7f6ef', '#16a36e'] : ms < 4 ? ['보통', '#fdf6e0', '#a17800'] : ms < 7 ? ['강함', '#fff0e2', '#c2620a'] : ['매우 강함', '#fdecec', '#e5484d']);

const state = { from: null, to: null, plan: null, sel: 0, active: 'from', timeMode: 'now', spotsOn: false, indoorOn: true };

const map = await createMap('map');
const G = { routes: map.group(), sel: map.group(), marks: map.group(), indoor: map.group(), spots: map.group(), pins: map.group(), me: map.group() };

// ───────────── 출발/도착 ─────────────
function pinHtml(label, color) {
  return `<div class="pin"><div class="head" style="background:${color}">${label}</div><div class="stem" style="background:${color}"></div><div class="base" style="background:${color}"></div></div>`;
}
function drawPins() {
  G.pins.clear();
  if (state.from) G.pins.marker(state.from.lat, state.from.lng, { html: pinHtml('출발', '#1f6feb'), size: [44, 52], anchor: 'bottom', z: 900 });
  if (state.to) G.pins.marker(state.to.lat, state.to.lng, { html: pinHtml('도착', '#e5484d'), size: [44, 52], anchor: 'bottom', z: 900 });
  $('fromInput').closest('.srow').classList.toggle('has', !!state.from);
  $('toInput').closest('.srow').classList.toggle('has', !!state.to);
  const hint = $('mapHint');
  hint.textContent = !state.from ? '지도를 눌러 출발지를 정하세요' : !state.to ? '이제 도착지를 눌러주세요' : '지도를 누르면 새 출발지로 바뀝니다';
}
function setPoint(key, p) {
  state[key] = p;
  $(key === 'from' ? 'fromInput' : 'toInput').value = p ? p.name : '';
  drawPins();
}

map.onClick((lat, lng) => {
  if (!inSeoul(lat, lng)) { setStatus('따뜨시는 서울 안에서만 길찾기를 지원합니다.', true); return; }
  const p = { name: '지도에서 선택한 위치', lat, lng };
  if (!state.from || state.to) { setPoint('to', null); setPoint('from', p); clearPlan(); }
  else { setPoint('to', p); runPlan(); }
});

// ───────────── 바람 카드 ─────────────
function renderWind(wx) {
  $('windSpeed').textContent = `${wx.windMs.toFixed(1)}m/s`;
  const [lv, bg, fg] = windLevel(wx.windMs);
  const lvEl = $('windLevel');
  lvEl.textContent = `바람 ${lv}`; lvEl.style.background = bg; lvEl.style.color = fg;
  $('windDir').textContent = `${dirName(wx.windDir)}풍 · ${dirName((wx.windDir + 180) % 360)}쪽으로 불어요`;
  const f = wx.feel;
  $('tempLine').textContent = !f ? `${wx.temp.toFixed(1)}°C`
    : f.daylight && f.sun - f.shade >= 1
      ? `${wx.temp.toFixed(1)}°C · 그늘 ${COLD_LABELS[coldLevel(f.shade)]} · 양지 ${COLD_LABELS[coldLevel(f.sun)]}`
      : `${wx.temp.toFixed(1)}°C · ${COLD_LABELS[coldLevel(f.shade)]}`;
  $('tempLine').title = f ? `체감온도(UTCI) 그늘 ${f.shade}° / 양지 ${f.sun}°` : '';
  // 화살표는 바람이 불어가는 방향을 가리킴
  $('windArrow').style.transform = `rotate(${(wx.windDir + 180) % 360}deg)`;
}

// ───────────── 검색 ─────────────
let sTimer, sItems = [], sActive = -1;
const sugg = $('suggest');
function closeSuggest() { sugg.classList.remove('open'); sActive = -1; }
function choose(it) {
  setPoint(state.active, { name: it.name, lat: it.lat, lng: it.lng });
  closeSuggest();
  map.panTo(it.lat, it.lng);
  if (state.from && state.to) runPlan();
  else if (state.active === 'from') $('toInput').focus();
}
for (const key of ['from', 'to']) {
  const input = $(key === 'from' ? 'fromInput' : 'toInput');
  input.addEventListener('focus', () => { state.active = key; });
  input.addEventListener('input', () => {
    state.active = key;
    clearTimeout(sTimer);
    const q = input.value.trim();
    if (q.length < 2) return closeSuggest();
    sTimer = setTimeout(async () => {
      try {
        sItems = await api(`/api/geocode?q=${encodeURIComponent(q)}`);
        sugg.innerHTML = sItems.length
          ? sItems.map((it, i) => `<li role="option" data-i="${i}"><b>${esc(it.name)}</b><small>${esc(it.address)}${it.category ? ' · ' + esc(it.category) : ''}</small></li>`).join('')
          : '<li class="empty">서울 안에서 검색 결과가 없습니다</li>';
        sugg.classList.add('open');
      } catch { closeSuggest(); }
    }, 250);
  });
  input.addEventListener('keydown', (e) => {
    if (!sugg.classList.contains('open') || !sItems.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      sActive = (sActive + (e.key === 'ArrowDown' ? 1 : -1) + sItems.length) % sItems.length;
      [...sugg.children].forEach((li, i) => li.setAttribute('aria-selected', i === sActive));
    } else if (e.key === 'Enter') { e.preventDefault(); choose(sItems[Math.max(0, sActive)]); }
    else if (e.key === 'Escape') closeSuggest();
  });
  input.addEventListener('blur', () => setTimeout(closeSuggest, 150));
}
sugg.addEventListener('mousedown', (e) => {
  const li = e.target.closest('li[data-i]');
  if (li) { e.preventDefault(); choose(sItems[+li.dataset.i]); }
});
document.querySelectorAll('[data-clear]').forEach((b) => b.addEventListener('click', () => {
  setPoint(b.dataset.clear, null); clearPlan();
  $(b.dataset.clear === 'from' ? 'fromInput' : 'toInput').focus();
}));
$('swapBtn').addEventListener('click', () => {
  const f = state.from; setPoint('from', state.to); setPoint('to', f);
  if (state.from && state.to) runPlan(); else clearPlan();
});

// ───────────── API ─────────────
async function api(url) {
  const res = await fetch(url);
  const j = await res.json();
  if (!res.ok) throw new Error(j.error || res.statusText);
  return j;
}
function setStatus(html, err = false) { const s = $('status'); s.innerHTML = html; s.classList.toggle('err', err); }
function clearPlan() {
  if (typeof stopFollow === 'function' && watchId != null) stopFollow();
  state.plan = null;
  G.routes.clear(); G.sel.clear(); G.marks.clear();
  $('results').innerHTML = ''; $('detail').innerHTML = ''; setStatus('');
  $('overall').hidden = true; $('modeTabs').hidden = true;
  $('mapHint').classList.remove('hide');
}

// ───────────── 경로 계획 ─────────────
async function runPlan() {
  if (!state.from || !state.to) { setStatus('출발지와 도착지를 정해주세요.', true); return; }
  const btn = $('goBtn');
  btn.disabled = true;
  G.routes.clear(); G.sel.clear(); G.marks.clear(); map.closePopup();
  $('results').innerHTML = ''; $('detail').innerHTML = '';
  $('overall').hidden = true; $('modeTabs').hidden = true;
  setStatus('<div class="loading"><span class="spinner"></span><span>바람·햇볕·실내 통로로 덜 추운 길을 찾는 중… <span class="meta">보통 몇 초면 끝나요</span></span></div>');
  const q = new URLSearchParams({ from: `${state.from.lat},${state.from.lng}`, to: `${state.to.lat},${state.to.lng}`, warmth: $('warmth').value });
  if (state.timeMode === 'custom' && $('timeInput').value) q.set('time', new Date($('timeInput').value).toISOString());
  if ($('sim').value) q.set('sim', $('sim').value);
  try {
    const plan = await api('/api/plan?' + q);
    state.plan = plan;
    // 처음 보여줄 탭과 경로: 종합 추천을 따름
    state.mode = plan.overall?.type || (plan.routes.length ? 'walk' : 'transit');
    state.sel = state.mode === 'walk' && plan.overall?.type === 'walk' ? plan.overall.i : 0;
    state.tsel = plan.overall?.type === 'transit' ? plan.overall.i : 0;
    renderWind(plan.weather);
    renderProviders(plan.providers);
    const warn = plan.warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('');
    const sim = $('sim').value ? ' · <b>시뮬레이션 날씨</b>' : '';
    const how = !plan.routes.length ? '6km가 넘어 대중교통만 비교' : plan.mode === 'graph' ? `보행로 직접 탐색 · 건물 ${plan.buildingsAnalyzed.toLocaleString()}동 반영` : `기본 경로 ${plan.routes.length}개 중 선택`;
    setStatus(`<span class="meta">${how}${sim}</span>${warn}`);
    renderOverall();
    renderMode();
    renderSpots(plan.spots, plan.indoorWays);
    $('mapHint').classList.add('hide');
    fitCurrent();
  } catch (e) {
    setStatus('길찾기 실패: ' + esc(e.message), true);
  } finally { btn.disabled = false; }
}

// 지하·실내 배지: 30% 이상이면 '지하로 이어진 길'로 강조
const indoorBadge = (pct) => (pct >= 30
  ? `<span class="badge b-in strong">🚇 지하로 이어진 길 · 실내 ${Math.round(pct)}%</span>`
  : `<span class="badge b-in">실내 ${Math.round(pct)}%</span>`);
// 대중교통: 바깥 걷기 구간(역 안 환승 제외) 중 지하·실내 비율
function transitIndoorPct(t) {
  let all = 0, ind = 0;
  for (const s of t.segs) if (s.type === 'walk' && !s.indoor && s.samples?.length) { all += s.samples.length; ind += s.samples.filter((x) => x.indoor).length; }
  return all ? (100 * ind) / all : 0;
}
function whyText(r, base) {
  const mins = (x) => Math.max(1, Math.round(x / 60)); // 카드에 보이는 분과 같은 기준
  const dt = mins(r.duration) - mins(base.duration);
  if (r === base) return r.recommended ? (base.stats.coldScore ? '가장 빠르면서 가장 덜 추운 길이에요.' : '춥지 않은 날씨라 빠른 길이면 충분해요.') : '가장 빠른 길이에요.';
  // 정밀한 %는 모델 계산값이라 단계로만 표현 + 왜 덜 추운지(실내·바람·볕)
  const dc = base.stats.coldScore ? (base.stats.coldScore - r.stats.coldScore) / base.stats.coldScore : 0;
  const better = dc >= 0.03;
  const level = dc >= 0.4 ? '훨씬 덜 추워요' : dc >= 0.15 ? '덜 추워요' : better ? '조금 덜 추워요' : dc <= -0.03 ? '<b class="neg">더 추워요</b>' : '추위는 비슷해요';
  const why = [];
  if (r.stats.indoorPct - base.stats.indoorPct >= 10) why.push(`지하·실내 ${Math.round(r.stats.indoorPct)}%`);
  if (r.stats.shelteredPct - base.stats.shelteredPct >= 10 || base.stats.gustyPct - r.stats.gustyPct >= 10) why.push('바람 막힌 길 위주');
  if (r.stats.sunnyPct - base.stats.sunnyPct >= 10) why.push('볕 드는 쪽 위주');
  const time = dt > 0 ? `${dt}분 더 걸리${better ? '지만' : '고'}` : dt < 0 ? `${-dt}분 빠르고` : '시간은 같고';
  return `가장 빠른 길보다 ${time} ${better ? `<b>${level}</b>` : level}${better && why.length ? ` (${why.join(' · ')})` : ''}.`;
}

function renderCards() {
  const { routes } = state.plan;
  const base = routes.find((r) => r.fastest);
  const nb = state.plan.noBetter ? `<div class="warn" style="background:#e7f6ef;color:#0f6b48;margin:0">빠른 길이 이미 가장 덜 추운 길이에요. 돌아가도 덜 추워지지 않아서 다른 길은 보여드리지 않아요.</div>` : '';
  $('results').innerHTML = nb + routes.map((r, i) => {
    const step = Math.max(1, Math.floor(r.samples.length / 28));
    const bar = r.samples.filter((_, k) => k % step === 0).map((s) => `<i style="background:${s.indoor ? '#7b5cd6' : coldColor(s.feel)}"></i>`).join('');
    const badges = [
      r.recommended && '<span class="badge b-rec">추천</span>',
      `<span class="badge b-cold">밖에서 추운 시간 ${Math.round(r.stats.coldMinutes)}분</span>`,
      r.stats.indoorPct >= 5 && indoorBadge(r.stats.indoorPct),
      r.stats.iceDangerM >= 24 && `<span class="badge b-ice">결빙 ${fmtDist(Math.round(r.stats.iceDangerM))}</span>`,
    ].filter(Boolean).join('');
    return `<button type="button" class="card ${i === state.sel ? 'sel' : ''}" data-i="${i}">
      <div class="c-label c-${r.kind || 'etc'}">${esc(r.label)}</div>
      <div class="c-top"><span class="c-time">${fmtMin(r.duration)}</span><span class="c-dist">${fmtDist(r.distance)}</span>
        <span class="c-wind" title="평균 체감온도(UTCI) ${Math.round(r.stats.avgFeel)}°"><b style="color:${coldText(r.stats.avgFeel)}">${COLD_LABELS[coldLevel(r.stats.avgFeel)]}</b><small>${Math.round(r.stats.avgFeel)}°</small></span></div>
      ${badges ? `<div class="badges">${badges}</div>` : ''}
      <div class="windbar">${bar}</div>
      <div class="why">${whyText(r, base)}</div>
    </button>`;
  }).join('');
  $('results').querySelectorAll('.card').forEach((c) => c.addEventListener('click', () => { state.sel = +c.dataset.i; renderCards(); renderRoutes(); }));
}

function runs(samples, keyFn) {
  const out = [];
  for (const s of samples) {
    const k = keyFn(s), last = out[out.length - 1];
    if (last && last.k === k) last.pts.push(s); else out.push({ k, pts: last ? [last.pts[last.pts.length - 1], s] : [s] });
  }
  return out;
}

// 미끄러운 구간이 걷는 길의 30% 이상이면 '주의' 표시는 생략하고 배너로 한 번에 알림 (표시가 너무 많으면 경고가 무시됨)
const ICE_WIDE = 0.3;
function renderRoutes() {
  G.routes.clear(); G.sel.clear(); G.marks.clear();
  const { routes } = state.plan;
  routes.forEach((r, i) => { if (i !== state.sel) G.routes.polyline(r.coords, { color: '#9aa4b1', weight: 6, opacity: 0.75 }); });
  const r = routes[state.sel];
  G.sel.polyline(r.coords, { color: '#ffffff', weight: 13 });
  for (const g of runs(r.samples, (s) => (s.indoor ? 'in' : coldLevel(s.feel)))) {
    if (g.pts.length < 2) continue;
    G.sel.polyline(g.pts.map((s) => [s.lat, s.lng]), { color: g.k === 'in' ? '#7b5cd6' : COLD_COLORS[g.k], weight: 8 });
  }
  const wideR = r.samples.filter((s) => s.ice > 0).length / Math.max(1, r.samples.length) >= ICE_WIDE;
  const ice = runs(r.samples, (s) => s.ice > 0).filter((g) => g.k && g.pts.length >= 3).map((g) => ({ ...g, lvl: Math.max(...g.pts.map((s) => s.ice)) })).filter((g) => !wideR || g.lvl === 2);
  for (const g of ice) {
    const s = g.pts[Math.floor(g.pts.length / 2)];
    G.marks.marker(s.lat, s.lng, {
      html: `<div class="ice ${g.lvl === 1 ? 'mid' : ''}">!</div>`, size: [22, 22], z: 700,
      popup: `<b>결빙 ${g.lvl === 2 ? '위험' : '주의'}</b> · 약 ${(g.pts.length - 1) * 12}m<br><small>낮에도 그늘진 구간이라 빙판이 남아 있을 수 있어요.</small>`,
    });
  }
  renderDetail(r, ice);
}

function renderDetail(r, ice) {
  const items = [];
  const open = state.plan.spots.filter((s) => s.open === true);
  for (const s of open.slice(0, 4)) {
    const st = SPOT[s.kind] || SPOT.shelter;
    items.push(`<li><span class="di" style="background:${st.c}">${st.t}</span><span><b>${esc(s.name)}</b> <span class="open">운영 중</span><br><small>${st.label}${s.today && s.today !== '24시간' ? ' · 오늘 ' + esc(s.today) : ''}</small></span></li>`);
  }
  if (r.stats.indoorPct >= 5) items.push(`<li><span class="di" style="background:#7b5cd6">실</span><span>지하·실내 통로로 <b>${Math.round(r.stats.indoorPct)}%</b> 구간을 지나요</span></li>`);
  if (ice.length) items.push(`<li><span class="di" style="background:#e5484d">!</span><span>결빙 주의 구간 ${ice.length}곳 — 지도에서 빨간 표시를 확인하세요</span></li>`);
  $('detail').innerHTML = `${FOLLOW_BTN}${items.length ? `<h3>이 길에서</h3><ul class="dlist">${items.join('')}</ul>` : ''}`;
}

// ───────────── 도보 / 대중교통 전환 ─────────────
const MODE_NAMES = { walk: '도보', transit: '대중교통' };
function transitName(t) { return t.summary || '대중교통'; }

function renderOverall() {
  const el = $('overall'), p = state.plan, o = p.overall;
  if (!o || (!p.transit.length && p.routes.length < 2)) { el.hidden = true; return; }
  const best = o.type === 'walk' ? p.routes[o.i] : p.transit[o.i];
  const name = o.type === 'walk' ? `걸어서 · ${best.label}` : transitName(best);
  // 비교 기준: 빠른 길로 걷기 (도보가 없으면 가장 빠른 대중교통). 차이는 '밖에 있는 시간(분)'으로
  const outMinOf = (r) => Math.round((r.stats ? r.duration * (1 - (r.stats.indoorPct || 0) / 100) : r.outdoorSec ?? 0) / 60);
  const walkFast = p.routes.find((r) => r.fastest);
  const ref = walkFast || p.transit.find((t) => t.fastest) || p.transit[0];
  const coldNow = (o.type === 'walk' ? best.stats.coldScore : best.coldScore) > 0 || (ref.stats ? ref.stats.coldScore : ref.coldScore) > 0;
  let cmp;
  if (!coldNow) cmp = '지금은 춥지 않아서 어느 방법이든 괜찮아요';
  else if (best === ref) cmp = o.type === 'walk' ? '빠른 길이 이미 가장 덜 추운 길이에요' : '가장 빠르면서 가장 덜 추워요';
  else {
    const dt = Math.round((best.duration - ref.duration) / 60);
    const refTxt = walkFast ? `빠른 길로 걸으면 밖에 ${outMinOf(ref)}분` : `가장 빠른 방법은 밖에 ${outMinOf(ref)}분`;
    cmp = `${refTxt} → 이 방법은 <b>밖에 ${outMinOf(best)}분</b>${dt ? ` · ${dt > 0 ? `${dt}분 더 걸려요` : `${-dt}분 빨라요`}` : ''}`;
  }
  // 이 방법에서 꼭 할 일 한 가지: 정류장에서 어디서 기다릴지 / 지하 통로
  const wait = o.type === 'transit' && best.segs.find((s) => s.type === 'wait' && s.mode === 'BUS' && (s.advice || s.shelter));
  const tip = !coldNow ? '' : wait ? waitAction(wait)
    : o.type === 'walk' && best.stats.indoorPct >= 20 ? `🚇 지하·실내 통로로 <b>${Math.round(best.stats.indoorPct)}%</b> 구간을 지나요` : '';
  // 빙판: 이 방법의 바깥 걷기 중 결빙 구간 길이 (24m 이상일 때만 — 한두 지점 잡음은 무시)
  const iceOf = (segs) => segs.reduce((a, s) => {
    if (!s.samples?.length) return a;
    const f = s.samples.filter((x) => x.ice > 0).length / s.samples.length, d = s.samples.some((x) => x.ice === 2);
    return { m: a.m + f * (s.dist || 0), danger: a.danger || d };
  }, { m: 0, danger: false });
  const walkSegs = o.type === 'walk' ? null : best.segs.filter((s) => s.type === 'walk');
  const ice = o.type === 'walk' ? { m: best.stats.iceM, danger: best.stats.iceDangerM > 0 } : iceOf(walkSegs);
  const walkM = o.type === 'walk' ? best.distance : walkSegs.reduce((a, s) => a + (s.dist || 0), 0);
  const widespread = walkM > 0 && ice.m / walkM >= ICE_WIDE;
  const iceLine = ice.m < 24 ? ''
    : widespread ? `<span class="ov-w">⚠️ 눈·비 뒤라 걷는 길${ice.m / walkM >= 0.8 ? ' <b>대부분</b>이' : `의 약 <b>${Math.round((100 * ice.m) / walkM / 10) * 10}%</b>가`} 미끄러울 수 있어요. ${ice.danger ? '전체적으로 천천히 걷고, 지도의 빨간 <b>!</b>(위험)는 특히 조심하세요.' : '전체적으로 천천히 걸으세요.'}</span>`
    : `<span class="ov-w">⚠️ 빙판 ${ice.danger ? '<b>위험</b>' : '주의'} 구간 약 ${fmtDist(Math.round(ice.m / 10) * 10)} — 지도의 <b>!</b> 표시 구간은 천천히 걸으세요</span>`;
  el.innerHTML = `<span class="ov-k">가장 덜 춥게 가는 방법</span><span class="ov-n">${esc(name)} · ${fmtMin(best.duration)}</span><span class="ov-c">${cmp}</span>${iceLine}${tip ? `<span class="ov-t">${tip}</span>` : ''}`;
  el.hidden = false;
  el.onclick = () => { state.mode = o.type; if (o.type === 'walk') state.sel = o.i; else state.tsel = o.i; renderMode(); fitCurrent(); };
}

function renderMode() {
  const p = state.plan, tabs = $('modeTabs');
  tabs.hidden = !(p.routes.length && p.transit.length);
  tabs.querySelectorAll('button').forEach((b) => {
    const on = b.dataset.mode === state.mode;
    b.classList.toggle('on', on); b.setAttribute('aria-selected', on);
    const n = b.dataset.mode === 'walk' ? p.routes.length : p.transit.length;
    b.textContent = `${MODE_NAMES[b.dataset.mode]} ${n}`;
  });
  if (state.mode === 'walk') { renderCards(); renderRoutes(); }
  else { renderTransitCards(); renderTransitMap(); }
}
$('modeTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (!b || !state.plan) return;
  state.mode = b.dataset.mode; renderMode(); fitCurrent();
});
function fitCurrent() {
  const p = state.plan;
  const pts = state.mode === 'walk'
    ? p.routes.flatMap((r) => r.coords.filter((_, i) => i % 3 === 0))
    : (p.transit[state.tsel]?.segs || []).flatMap((s) => (s.coords || [[s.stop.lat, s.stop.lng]]).filter((_, i) => i % 3 === 0));
  if (pts.length) map.fitBounds(pts);
}

const shelterLabel = (sh) => (!sh ? '' : sh.kind === 'smartShelter' ? ' · 스마트쉼터(난방)' : sh.kind === 'heated' ? ' · 온열의자' : ' · 바람막이 쉘터');
const mm = (sec) => `${Math.max(1, Math.round(sec / 60))}분`;
const hhmm = (d) => new Date(d).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Seoul' });
// 버스 대기: '어디서 기다리다 언제 나가는지' 행동으로 안내 (실시간이면 시각, 아니면 몇 분 전)
function waitAction(s) {
  const a = s.advice, rt = s.source === 'realtime' && s.arriveAt;
  const bus = rt ? ` · ${esc(s.route)}번 ${hhmm(s.arriveAt)} 도착` : '';
  if (a?.inShelter) return `🔥 <b>${esc(s.stop.name)}</b> 정류장 <b>스마트쉼터 안에서</b> 기다리세요${bus}`;
  if (a) {
    const when = rt ? `<b>${hhmm(new Date(s.arriveAt).getTime() - a.leadSec * 1000)}</b>에 나가세요 (${esc(s.route)}번 ${hhmm(s.arriveAt)} 도착)` : `버스 도착 <b>${a.leaveBeforeMin}분 전</b>에 나가세요`;
    return `☕ <b>${esc(a.place)}</b>(${a.dist}m)에서 기다리다 ${when}`;
  }
  if (s.shelter) return `🧱 <b>${esc(s.stop.name)}</b> 정류장 ${s.shelter.kind === 'heated' ? '온열의자' : '바람막이 쉘터'}에서 기다리세요${bus}`;
  return `🥶 <b>${esc(s.stop.name)}</b> 정류장 근처엔 바람 피할 곳이 없어요${bus}`;
}
// 안내대로 했을 때 밖에 서 있는 시간 변화 (실내에서 기다릴 때만 줄어듦)
const outdoorLine = (s) => (s.advice && !s.advice.inShelter && s.outdoorSec < s.waitSec - 30
  ? `<small class="dim">밖에 서 있는 시간 ${mm(s.waitSec)} → ${mm(s.outdoorSec)}</small>` : '');
function legChips(t) {
  return t.segs.map((s) => {
    if (s.type === 'walk') return s.sec < 30 ? '' : `<span class="lg lg-walk${s.indoor ? ' in' : ''}">${s.indoor ? '역 안 환승' : '걷기'} ${mm(s.sec)}</span>`;
    if (s.type === 'wait') {
      const est = s.source === 'estimate' ? '<i>추정</i>' : '';
      if (s.mode === 'SUBWAY') return `<span class="lg lg-wait in">역에서 대기 ${mm(s.waitSec)}${est}</span>`;
      return `<span class="lg lg-wait${s.advice && !s.advice.inShelter ? ' in' : ''}">${s.advice?.inShelter ? '쉼터 안 대기' : s.advice ? '실내 대기' : s.shelter ? '쉘터 대기' : '밖에서 대기'} ${mm(s.waitSec)}${est}</span>`;
    }
    return `<span class="lg lg-ride" style="background:${s.color || '#4a5462'}">${esc(s.mode === 'BUS' ? s.route : s.route)}</span>`;
  }).filter(Boolean).join('<span class="lg-arrow">›</span>');
}

function renderTransitCards() {
  const p = state.plan;
  // 선택지 비교: 추위는 막대(상대 비교), 차이는 사용자가 확인할 수 있는 '분'으로
  const maxCold = Math.max(...p.transit.map((t) => t.coldScore));
  const fast = p.transit.find((t) => t.fastest) || p.transit[0];
  const outMin = (t) => Math.round((t.outdoorSec ?? 0) / 60);
  // '가장 빠른 방법보다 …': 시간과 밖에 있는 시간이 같은 방향이면 '~고 ~도', 반대면 '~지만'
  const vsFast = (dMin, dOut, a, b) => {
    const time = dMin > 0 ? `<span class="nt">${dMin}분 더</span> 걸리` : '시간은 같';
    const out = dOut > 0 ? `밖에 있는 시간이 <b>${dOut}분 짧아요</b>` : dOut < 0 ? `밖에 있는 시간${dMin > 0 ? '도' : '이'} <b class="neg">${-dOut}분 길어요</b>` : '밖에 있는 시간은 비슷해요';
    return `가장 빠른 방법보다 ${time}${dMin > 0 && dOut > 0 ? '지만' : '고'} ${out} (${a}분 → ${b}분).`;
  };
  $('results').innerHTML = p.transit.map((t, i) => {
    const dMin = Math.round((t.duration - fast.duration) / 60), dOut = outMin(fast) - outMin(t);
    const why = maxCold === 0 ? '밖에서 추운 구간이 거의 없어요.'
      : t === fast ? (p.transit.some((o) => outMin(o) < outMin(t)) ? '가장 빠르지만 밖에 있는 시간이 더 짧은 방법이 있어요.' : '가장 빠르고 밖에 있는 시간도 가장 짧아요.')
      : vsFast(dMin, dOut, outMin(fast), outMin(t));
    const bar = maxCold > 0 ? `<div class="coldbar" title="추위 (이 검색 안에서 비교)"><span>추위</span><i><b style="width:${Math.max(3, Math.round((100 * t.coldScore) / maxCold))}%;background:${t.coldScore === Math.min(...p.transit.map((o) => o.coldScore)) ? '#16a36e' : t.coldScore >= maxCold * 0.8 ? '#e5484d' : '#f59331'}"></b></i></div>` : '';
    const busWaits = t.segs.filter((s) => s.type === 'wait' && s.mode === 'BUS');
    return `<button type="button" class="card tcard ${i === state.tsel ? 'sel' : ''}" data-i="${i}">
      <div class="c-label ${t.recommended ? 'c-warm' : 'c-fast'}">${esc(t.label)}</div>
      <div class="c-top"><span class="c-time">${fmtMin(t.duration)}</span><span class="c-dist">${t.fare ? t.fare.toLocaleString() + '원 · ' : ''}환승 ${t.transfers}회</span>
        <span class="c-wind"><small>밖에 있는 시간</small><b style="color:#2f6fd1">${outMin(t)}분</b></span></div>
      ${bar}
      ${transitIndoorPct(t) >= 30 ? `<div class="badges">${indoorBadge(transitIndoorPct(t))}</div>` : ''}
      <div class="legs">${legChips(t)}</div>
      ${busWaits.map((s) => `<div class="advice${s.advice || s.shelter ? '' : ' bad'}">${waitAction(s)}${outdoorLine(s) ? '<br>' + outdoorLine(s) : ''}</div>`).join('')}
      ${why ? `<div class="why">${why}</div>` : ''}
    </button>`;
  }).join('');
  $('results').querySelectorAll('.card').forEach((c) => c.addEventListener('click', () => { state.tsel = +c.dataset.i; renderTransitCards(); renderTransitMap(); fitCurrent(); }));
}

function renderTransitMap() {
  G.routes.clear(); G.sel.clear(); G.marks.clear();
  const t = state.plan.transit[state.tsel];
  if (!t) return;
  // 탑승 구간 먼저(아래), 걷기 구간 위에
  for (const s of t.segs) if (s.type === 'ride') {
    G.sel.polyline(s.coords, { color: '#ffffff', weight: 11 });
    G.sel.polyline(s.coords, { color: s.color || '#4a5462', weight: 7 });
  }
  for (const s of t.segs) if (s.type === 'walk') {
    if (s.indoor || !s.samples?.length) { G.sel.polyline(s.coords, { color: '#7b5cd6', weight: 6, opacity: 0.8 }); continue; }
    G.sel.polyline(s.coords, { color: '#ffffff', weight: 11 });
    for (const g of runs(s.samples, (x) => (x.indoor ? 'in' : coldLevel(x.feel)))) {
      if (g.pts.length < 2) continue;
      G.sel.polyline(g.pts.map((x) => [x.lat, x.lng]), { color: g.k === 'in' ? '#7b5cd6' : COLD_COLORS[g.k], weight: 7 });
    }
    // 걷는 구간의 빙판 표시 (도보 지도와 같은 기준: 연속 3개 지점 이상)
    const wideS = s.samples.filter((x) => x.ice > 0).length / s.samples.length >= ICE_WIDE;
    for (const g of runs(s.samples, (x) => x.ice > 0)) {
      if (!g.k || g.pts.length < 3) continue;
      const lvl = Math.max(...g.pts.map((x) => x.ice)), x = g.pts[Math.floor(g.pts.length / 2)];
      if (wideS && lvl < 2) continue;
      G.marks.marker(x.lat, x.lng, { html: `<div class="ice ${lvl === 1 ? 'mid' : ''}">!</div>`, size: [22, 22], z: 700,
        popup: `<b>결빙 ${lvl === 2 ? '위험' : '주의'}</b><br><small>낮에도 그늘진 구간이라 빙판이 남아 있을 수 있어요.</small>` });
    }
  }
  for (const s of t.segs) if (s.type === 'wait') {
    const bus = s.mode === 'BUS';
    const txt = `${bus ? '대기' : '역 대기'} ${mm(s.waitSec)}`;
    G.marks.marker(s.stop.lat, s.stop.lng, {
      html: `<div class="waitpin ${bus ? '' : 'in'}">${txt}</div>`, size: [74, 24], z: 800,
      popup: `<b>${esc(s.stop.name)}</b> · ${esc(s.route)}<br>${bus
        ? `정류장 체감 ${Math.round(s.utci)}°${shelterLabel(s.shelter)}<br>대기 ${mm(s.waitSec)} ${s.source === 'estimate' ? '(추정)' : `(실시간: ${esc(s.arrivalMsg || '')})`}<br>${waitAction(s)}`
        : '지하 승강장에서 기다려요 (추위 없음)'}`,
    });
  }
  renderTransitDetail(t);
}

function renderTransitDetail(t) {
  const items = [];
  for (const s of t.segs) {
    if (s.type === 'walk' && !s.indoor && s.sec >= 30) items.push(`<li><span class="di" style="background:${coldColor(s.avgFeel ?? 0)}">걷</span><span>걷기 ${mm(s.sec)} · 평균 체감 ${Math.round(s.avgFeel ?? 0)}°${s.coldMinutes ? ` · 추운 시간 ${Math.round(s.coldMinutes)}분` : ''}</span></li>`);
    if (s.type === 'wait' && s.mode === 'BUS') items.push(`<li><span class="di" style="background:#f59331">대</span><span><b>${esc(s.stop.name)}</b>에서 ${esc(s.route)} 대기 ${mm(s.waitSec)}${s.source === 'estimate' ? ' (추정)' : ''} · 체감 ${Math.round(s.utci)}°${shelterLabel(s.shelter)}<br><small>${waitAction(s)}</small></span></li>`);
    if (s.type === 'wait' && s.mode === 'SUBWAY') items.push(`<li><span class="di" style="background:#7b5cd6">역</span><span>${esc(s.stop.name)}역 승강장 대기 ${mm(s.waitSec)} (실내)</span></li>`);
    if (s.type === 'ride') items.push(`<li><span class="di" style="background:${s.color || '#4a5462'}">탑</span><span>${esc(s.route)}${s.alts?.length > 1 ? ` <small>(또는 ${esc(s.alts.filter((a) => a !== s.route).slice(0, 3).join(', '))})</small>` : ''} · ${esc(s.from)} → ${esc(s.to)} (${s.stops ? s.stops - 1 + '정거장, ' : ''}${mm(s.sec)})</span></li>`);
  }
  $('detail').innerHTML = `${FOLLOW_BTN}<h3>이 경로에서</h3><ul class="dlist">${items.join('')}</ul>`;
}

// ───────────── 따라가기 (내 위치 안내) ─────────────
const FOLLOW_BTN = '<div class="actrow"><button type="button" class="followbtn" data-follow>따라가기</button><button type="button" class="sharebtn" data-share>공유</button></div>';
// 결과 공유: 배너의 요약(가장 덜 춥게 가는 방법 + 밖에 있는 시간 비교)을 메신저로
async function shareResult() {
  const p = state.plan; if (!p) return;
  const ov = $('overall');
  const lines = ov.hidden ? [] : [...ov.querySelectorAll('.ov-n, .ov-c')].map((e) => e.innerText.trim());
  const route = `${state.from?.name || '출발'} → ${state.to?.name || '도착'}`;
  const text = [`[따뜨시] ${route}`, ...lines].join('\n');
  const url = location.origin + '/';
  try {
    if (navigator.share) { await navigator.share({ title: '따뜨시', text, url }); return; }
    await navigator.clipboard.writeText(text + '\n' + url);
    setStatus('<span class="meta">결과를 복사했어요. 메신저에 붙여넣기 하세요.</span>');
  } catch (e) { if (e?.name !== 'AbortError') setStatus('공유하지 못했어요: ' + esc(e.message || e), true); }
}
const toRad = Math.PI / 180;
const meters = (a, b) => { const dx = (b[1] - a[1]) * Math.cos(a[0] * toRad) * 111320, dy = (b[0] - a[0]) * 110540; return Math.hypot(dx, dy); };

// 안내할 경로: 좌표열 + 누적거리 + 앞으로 알려줄 지점(결빙·강한 추위·탑승)
function followTrack() {
  const p = state.plan;
  if (state.mode === 'walk') {
    const r = p.routes[state.sel];
    const events = [];
    for (const g of runs(r.samples, (s) => (s.indoor ? 'in' : s.ice > 0 ? 'ice' : coldLevel(s.feel) >= 3 ? 'cold' : '')))
      if (g.k && g.pts.length >= 2) events.push({ at: [g.pts[0].lat, g.pts[0].lng], text: g.k === 'ice' ? '결빙 주의 구간' : g.k === 'in' ? '지하·실내 통로 시작' : '강한 추위 구간' });
    return { coords: r.coords, events, walkOnly: true };
  }
  const t = p.transit[state.tsel];
  const coords = [], events = [];
  for (const s of t.segs) {
    if (s.coords) coords.push(...s.coords);
    if (s.type === 'wait') events.push({ at: [s.stop.lat, s.stop.lng], text: `${s.stop.name}에서 ${s.route} 탑승${s.advice?.inShelter ? ' (스마트쉼터)' : s.advice ? ` · ${s.advice.place}에서 대기` : ''}` });
  }
  return { coords, events, walkOnly: false, busWaits: t.segs.filter((s) => s.type === 'wait' && s.mode === 'BUS') };
}

let watchId = null;
// ── 정류장 근처에서: 실시간 도착을 20초마다 받아 '지금 나가세요' 알림
let arr = null; // { w, data, got, poll, tick, alerted }
function stopArrival() { if (arr) { clearInterval(arr.poll); clearInterval(arr.tick); } arr = null; $('followBar').classList.remove('go'); }
function startArrival(w) {
  stopArrival();
  arr = { w, data: null, got: 0, alerted: false };
  const fetchIt = async () => {
    try {
      const q = new URLSearchParams({ stop: w.stop.name, routes: (w.alts?.length ? w.alts : [w.route]).slice(0, 3).join(','), next: w.nextStop || '' });
      const d = await api(`/api/arrival?${q}`);
      if (arr?.w === w) { arr.data = d; arr.got = Date.now(); renderArrival(); }
    } catch { /* 다음 주기에 다시 */ }
  };
  fetchIt();
  arr.poll = setInterval(fetchIt, 20000);
  arr.tick = setInterval(renderArrival, 1000);
}
function alertGo(text) {
  $('followBar').classList.add('go');
  try { navigator.vibrate?.([300, 150, 300, 150, 300]); } catch { /* 진동 미지원 */ }
  try { if ('Notification' in window && Notification.permission === 'granted') new Notification('따뜨시', { body: text, tag: 'ttatteusi-go' }); } catch { /* 알림 미지원 */ }
}
function renderArrival() {
  if (!arr) return;
  const { w, data } = arr, a = w.advice;
  const where = a?.inShelter ? '정류장 스마트쉼터 안에서 기다리세요' : a ? `${a.place}에서 기다리세요` : w.shelter ? '정류장 쉘터에서 기다리세요' : '정류장에서 기다리세요';
  if (!data) { $('fwRemain').textContent = where; $('fwNext').textContent = '버스 도착 정보를 받는 중…'; return; }
  if (!data.realtime) { $('fwRemain').textContent = where; $('fwNext').textContent = `실시간 도착 정보가 없어요 · 예상 대기 약 ${mm(w.waitSec)}`; return; }
  const left = Math.max(0, data.sec - (Date.now() - arr.got) / 1000);
  const lead = a?.leadSec ?? 0, leaveIn = left - lead;
  const cnt = (x) => (x >= 60 ? `${Math.floor(x / 60)}분 ${Math.round(x % 60)}초` : `${Math.round(x)}초`);
  const busTxt = `${data.route}번 ${left < 40 ? '곧 도착' : cnt(left) + ' 후 도착'}`;
  if (lead > 0 && leaveIn <= 0) {
    const go = a?.inShelter ? '버스가 곧 와요 — 쉼터에서 나가세요' : '지금 나가세요';
    $('fwRemain').textContent = go; $('fwNext').textContent = busTxt;
    if (!arr.alerted) { arr.alerted = true; alertGo(`${go} · ${busTxt}`); }
    return;
  }
  $('fwRemain').textContent = where;
  $('fwNext').textContent = lead > 0 ? `${busTxt} · ${cnt(leaveIn)} 뒤에 나가면 돼요` : busTxt;
}
function stopFollow() {
  if (watchId != null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
  watchId = null; stopArrival(); G.me.clear(); $('followBar').hidden = true;
}
function startFollow() {
  const tr = followTrack();
  if (!tr.coords.length) return;
  const cum = [0];
  for (let i = 1; i < tr.coords.length; i++) cum.push(cum[i - 1] + meters(tr.coords[i - 1], tr.coords[i]));
  const total = cum[cum.length - 1];
  const along = (pt) => { // 경로 위 가장 가까운 지점까지의 누적거리와 이탈 거리
    let best = { d: Infinity, s: 0 };
    for (let i = 1; i < tr.coords.length; i++) {
      const a = tr.coords[i - 1], b = tr.coords[i], L = cum[i] - cum[i - 1] || 1;
      const ax = 0, ay = 0, bx = (b[1] - a[1]) * Math.cos(a[0] * toRad) * 111320, by = (b[0] - a[0]) * 110540;
      const px = (pt[1] - a[1]) * Math.cos(a[0] * toRad) * 111320, py = (pt[0] - a[0]) * 110540;
      const k = Math.max(0, Math.min(1, ((px - ax) * bx + (py - ay) * by) / (L * L)));
      const d = Math.hypot(px - k * bx, py - k * by);
      if (d < best.d) best = { d, s: cum[i - 1] + k * L };
    }
    return best;
  };
  const evAt = tr.events.map((e) => ({ ...e, s: along(e.at).s }));
  const waitsAt = (tr.busWaits || []).map((w) => ({ w, s: along([w.stop.lat, w.stop.lng]).s }));
  // 버스 타는 경로면 '나가세요' 알림을 위해 알림 권한 요청 (버튼을 누른 지금만 가능)
  if (waitsAt.length && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  $('followBar').hidden = false;
  $('fwRemain').textContent = '내 위치를 찾는 중…'; $('fwNext').textContent = '';
  if (!navigator.geolocation) { $('fwRemain').textContent = '이 기기에서는 위치를 쓸 수 없어요'; return; }
  watchId = navigator.geolocation.watchPosition((pos) => {
    const me = [pos.coords.latitude, pos.coords.longitude];
    G.me.clear();
    G.me.marker(me[0], me[1], { html: '<div class="me"></div>', size: [20, 20], z: 1000 });
    map.panTo(me[0], me[1]);
    const { d, s } = along(me);
    // 다음 버스 정류장 250m 안: 실시간 도착 안내로 전환 (정류장을 80m 지나면 탄 것으로 보고 해제)
    const wa = waitsAt.find((x) => x.s > s - 80);
    const nearStop = wa && meters(me, [wa.w.stop.lat, wa.w.stop.lng]) < 250;
    if (nearStop) { if (arr?.w !== wa.w) startArrival(wa.w); renderArrival(); return; }
    if (arr) stopArrival();
    if (d > 60) { $('fwRemain').textContent = '경로에서 벗어났어요'; $('fwNext').textContent = `경로까지 약 ${Math.round(d)}m`; return; }
    const left = Math.max(0, total - s);
    $('fwRemain').textContent = left < 25 ? '거의 다 왔어요' : `남은 거리 ${fmtDist(Math.round(left / 10) * 10)}${tr.walkOnly ? ` · 약 ${fmtMin(left / 1.15)}` : ''}`;
    const next = evAt.find((e) => e.s > s + 5);
    $('fwNext').textContent = next ? `${fmtDist(Math.round((next.s - s) / 10) * 10)} 앞 ${next.text}` : '';
  }, (err) => {
    $('fwRemain').textContent = err.code === 1 ? '위치 권한이 필요해요' : '위치를 찾지 못했어요';
    $('fwNext').textContent = err.code === 1 ? '브라우저 주소창에서 위치 권한을 허용해 주세요' : '';
  }, { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 });
}
$('detail').addEventListener('click', (e) => { if (e.target.closest('[data-follow]')) { stopFollow(); startFollow(); } if (e.target.closest('[data-share]')) shareResult(); });
$('followStop').addEventListener('click', stopFollow);

// ───────────── 온기 쉼터 · 실내 ─────────────
function renderSpots(spots, indoorWays) {
  G.spots.clear(); G.indoor.clear();
  for (const sp of spots) {
    const st = SPOT[sp.kind] || SPOT.shelter;
    const status = sp.open === true ? '<b style="color:#16a36e">지금 운영 중</b>' : sp.open === false ? '<b style="color:#e5484d">지금은 운영 시간 아님</b>' : '<small>운영 여부 정보 없음</small>';
    G.spots.marker(sp.lat, sp.lng, {
      html: `<div class="spot ${sp.open === false ? 'closed' : ''}" style="border-color:${st.c};color:${st.c}">${st.t}${sp.open ? '<i class="live"></i>' : ''}</div>`,
      size: [28, 28], z: sp.open ? 600 : 400,
      popup: `<b>${esc(sp.name)}</b><br><small>${st.label}${sp.facility ? ' · ' + esc(sp.facility) : ''}</small><br>${status}${sp.today ? `<br><small>오늘 ${esc(sp.today)}</small>` : ''}${sp.address ? `<br><small>${esc(sp.address)}</small>` : ''}`,
    });
  }
  for (const w of indoorWays || []) G.indoor.polyline(w, { color: '#7b5cd6', weight: 4, opacity: 0.55 });
  G.spots.setVisible(state.spotsOn); G.indoor.setVisible(state.indoorOn);
}
function toggle(btn, key, group) {
  state[key] = !state[key];
  btn.classList.toggle('on', state[key]); btn.setAttribute('aria-pressed', state[key]);
  group.setVisible(state[key]);
}
$('tgSpots').addEventListener('click', (e) => toggle(e.currentTarget, 'spotsOn', G.spots));
$('tgIndoor').addEventListener('click', (e) => toggle(e.currentTarget, 'indoorOn', G.indoor));
async function loadNearby(silent = false) {
  const [lat, lng] = map.getCenter();
  if (!silent) setStatus('<div class="loading"><span class="spinner"></span>주변 온기 쉼터를 찾는 중…</div>');
  try {
    const j = await api(`/api/spots?at=${lat},${lng}`);
    renderSpots(j.spots, j.indoorWays);
    const open = j.spots.filter((s) => s.open === true).length;
    if (!silent) setStatus(`<span class="meta">반경 900m 온기 쉼터·실내 공간 ${j.spots.length}곳 · 지금 운영 중 ${open}곳</span>`);
  } catch (e) { if (!silent) setStatus('불러오기 실패: ' + esc(e.message), true); }
}
$('nearBtn').addEventListener('click', () => loadNearby(false));

function renderProviders(p) {
  const names = { routing: '보행 경로', transit: '대중교통', geocode: '장소 검색', weather: '날씨', buildings: '건물', shelters: '쉼터' };
  $('providers').innerHTML = Object.entries(p).map(([k, v]) => `<li>${names[k] || k}: ${esc(v)}</li>`).join('') + `<li>지도: ${map.kind === 'tmap' ? 'TMAP' : 'OpenStreetMap (CARTO)'}</li>`;
}

// ───────────── 폼 ─────────────
$('searchForm').addEventListener('submit', (e) => { e.preventDefault(); runPlan(); });
document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => {
  state.timeMode = b.dataset.time;
  document.querySelectorAll('.seg button').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); });
  $('timeInput').hidden = state.timeMode !== 'custom';
  if (state.timeMode === 'custom' && !$('timeInput').value) {
    const d = new Date(); d.setHours(d.getHours() + 1, 0, 0, 0);
    $('timeInput').value = new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  updateTimeChip();
}));
$('timeInput').addEventListener('change', () => { updateTimeChip(); if (state.plan) runPlan(); });

// ───────────── 출발 시각 칩 ─────────────
const toLocalInput = (d) => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
function departure() { return state.timeMode === 'custom' && $('timeInput').value ? new Date($('timeInput').value) : null; }
function updateTimeChip() {
  const d = departure();
  let txt = '지금 출발';
  if (d) {
    const today = new Date(); const tmr = new Date(); tmr.setDate(today.getDate() + 1);
    const day = d.toDateString() === today.toDateString() ? '오늘' : d.toDateString() === tmr.toDateString() ? '내일' : `${d.getMonth() + 1}/${d.getDate()}`;
    txt = `${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 출발`;
  }
  const h = (d || new Date()).getHours(), dayTime = h >= 7 && h < 17;
  $('timeChip').innerHTML = `<span class="tc-ic">${dayTime ? '☀' : '☾'}</span>${txt}<span class="tc-caret">▾</span>`;
}
function setDeparture(d) {
  const btn = document.querySelector(`.seg button[data-time="${d ? 'custom' : 'now'}"]`);
  if (d) $('timeInput').value = toLocalInput(d);
  btn.click();
  $('timePop').hidden = true; $('timeChip').setAttribute('aria-expanded', false);
  if (state.from && state.to) runPlan();
}
$('timeChip').addEventListener('click', () => {
  const open = $('timePop').hidden;
  $('timePop').hidden = !open; $('timeChip').setAttribute('aria-expanded', open);
  if (open) $('timePopInput').value = toLocalInput(departure() || new Date());
});
$('timePop').addEventListener('click', (e) => {
  const t = e.target.closest('button[data-t]')?.dataset.t;
  if (!t) return;
  if (t === 'now') return setDeparture(null);
  const d = new Date();
  if (/^\d+$/.test(t)) d.setMinutes(d.getMinutes() + +t);
  else { d.setHours(+t.slice(1), 0, 0, 0); if (d < new Date()) d.setDate(d.getDate() + 1); }
  setDeparture(d);
});
$('timePopInput').addEventListener('change', () => { if ($('timePopInput').value) setDeparture(new Date($('timePopInput').value)); });
document.addEventListener('click', (e) => { if (!e.target.closest('.timewrap')) { $('timePop').hidden = true; $('timeChip').setAttribute('aria-expanded', false); } });
updateTimeChip();
const detourLabel = () => { $('detourVal').textContent = `최대 +${Math.round((0.1 + 0.4 * +$('warmth').value) * 100)}% 돌아가도 OK`; };
$('warmth').addEventListener('input', detourLabel);
detourLabel();
$('warmth').addEventListener('change', () => { if (state.plan) runPlan(); });
$('sim').addEventListener('change', () => { if (state.from && state.to) runPlan(); });
document.querySelectorAll('[data-ex]').forEach((b) => b.addEventListener('click', () => {
  const [f, t] = EXAMPLES[+b.dataset.ex];
  setPoint('from', f); setPoint('to', t); runPlan();
}));

// 시작: 현재 바람 + 시청 주변 지하·실내 (온기 쉼터는 기본 꺼짐, 사용자가 켜면 표시)
api(`/api/weather?at=${SEOUL.center.join(',')}`).then(renderWind).catch(() => { $('windDir').textContent = '바람 정보를 불러오지 못했어요'; });
api('/api/config').then((c) => renderProviders(c.providers)).catch(() => {});
drawPins();
loadNearby(true);
