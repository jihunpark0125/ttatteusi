// 지도 어댑터 — TMAP 벡터 지도(Tmapv3)를 기본으로, 없으면 Leaflet(OSM)으로 대체.
// 앱 코드는 이 인터페이스만 사용합니다.
//   map.onClick(fn(lat,lng)), map.group() → { polyline, marker, clear, setVisible }
//   map.popup(lat,lng,html), map.closePopup(), map.fitBounds([[lat,lng],...]), map.panTo, map.getCenter()

export const SEOUL = { south: 37.413, west: 126.734, north: 37.715, east: 127.270, center: [37.5665, 126.978] };

export async function createMap(elId) {
  if (window.Tmapv3) {
    try {
      const api = tmapAdapter(elId);
      await api.ready; // 스타일 로드 전에 도형을 올리면 'No style loaded' 오류
      return api;
    } catch (e) { console.warn('TMAP 지도 생성 실패, Leaflet 사용', e); }
  }
  await loadLeaflet();
  return leafletAdapter(elId);
}

// ───────────── TMAP (Tmapv3) ─────────────
function tmapAdapter(elId) {
  const T = window.Tmapv3;
  const LL = (lat, lng) => new T.LatLng(lat, lng);
  const map = new T.Map(elId, { center: LL(...SEOUL.center), width: '100%', height: '100%', zoom: 15 });
  const ready = new Promise((resolve) => {
    let done = false;
    const fin = (why) => { if (!done) { done = true; window.__tmapReady = why; resolve(); } };
    try { map.on('ConfigLoad', () => fin('ConfigLoad')); } catch { /* 이벤트 미지원 */ }
    setTimeout(() => fin('timeout'), 5000);
  });
  try { map.setZoomLimit(11, 19); } catch { /* 일부 버전 미지원 */ }
  const readLL = (x) => {
    if (!x) return null;
    const lat = typeof x.lat === 'function' ? x.lat() : x.lat ?? x._lat ?? x.Ns;
    const lng = typeof x.lng === 'function' ? x.lng() : x.lng ?? x._lng ?? x.Es;
    return [lat, lng];
  };
  let popup = null;
  // 마커 클릭: TMAP 이벤트 대신 DOM에서 직접 처리하고, 같은 순간의 지도 클릭은 무시
  let mkSeq = 0, suppressUntil = 0;
  const mkHandlers = new Map();
  document.addEventListener('pointerdown', (e) => { if (e.target.closest?.('.ymk[data-mk], .ypop')) suppressUntil = Date.now() + 600; }, true);
  document.addEventListener('click', (e) => {
    const el = e.target.closest?.('.ymk[data-mk]');
    if (el) { suppressUntil = Date.now() + 600; mkHandlers.get(el.dataset.mk)?.(); }
  }, true);
  const api = {
    kind: 'tmap',
    ready,
    onClick(fn) {
      map.on('Click', (e) => {
        if (Date.now() < suppressUntil) return;
        const p = readLL(e?.data?.lngLat || e?.latLng);
        if (p) fn(p[0], p[1]);
      });
    },
    onMove(fn) { try { map.on('DragStart', fn); } catch { /* noop */ } },
    group() {
      const items = [];
      let visible = true;
      return {
        polyline(coords, o = {}) {
          const pl = new T.Polyline({
            path: coords.map(([a, b]) => LL(a, b)), strokeColor: o.color || '#333', strokeWeight: o.weight || 6,
            strokeOpacity: o.opacity ?? 1, direction: false, map: visible ? map : null,
          });
          items.push(pl); return pl;
        },
        marker(lat, lng, o = {}) {
          const [w, h] = o.size || [24, 24];
          // TMAP HTML 마커는 '아래 가운데'가 기준점 → center 앵커는 절반만큼 내려줌
          const id = String(++mkSeq);
          const clickable = !!(o.popup || o.onClick);
          const html = `<div class="ymk" ${clickable ? `data-mk="${id}"` : ''} style="width:${w}px;height:${h}px;${clickable ? 'cursor:pointer;' : 'pointer-events:none;'}${o.anchor === 'bottom' ? '' : 'transform:translateY(50%);'}">${o.html}</div>`;
          const mk = new T.Marker({ position: LL(lat, lng), iconHTML: html, iconSize: new T.Size(w, h), map: visible ? map : null });
          if (o.z) try { mk.setZIndex(o.z); } catch { /* noop */ }
          if (clickable) mkHandlers.set(id, () => { if (o.popup) api.popup(lat, lng, o.popup, o.anchor === 'bottom' ? h : h / 2); o.onClick?.(); });
          items.push(mk); return mk;
        },
        clear() { for (const it of items.splice(0)) { try { it.setMap(null); } catch { /* noop */ } } },
        // 이미 올라간 도형을 다시 setMap 하면 TMAP이 'Layer already exists' 오류를 내므로 바뀔 때만 적용
        setVisible(v) {
          if (v === visible) return;
          visible = v;
          for (const it of items) { try { it.setMap(v ? map : null); } catch { /* noop */ } }
        },
      };
    },
    popup(lat, lng, html, lift = 14) {
      api.closePopup();
      popup = new T.InfoWindow({ position: LL(lat, lng), content: `<div class="ypop" style="--lift:${lift + 10}px">${html}<button class="ypop-x" aria-label="닫기">×</button></div>`, type: 2, map });
      setTimeout(() => document.querySelector('.ypop-x')?.addEventListener('click', (ev) => { ev.stopPropagation(); api.closePopup(); }), 0);
    },
    closePopup() { if (popup) { popup.setMap(null); popup = null; } },
    fitBounds(pts) {
      if (!pts.length) return;
      // TMAP fitBounds는 여백 옵션이 없어서, 패널·시트에 가려지는 만큼 범위를 넓혀 경로가 보이는 영역에 오게 함
      let s = 90, n = -90, w = 180, e = -180;
      for (const [a, c] of pts) { s = Math.min(s, a); n = Math.max(n, a); w = Math.min(w, c); e = Math.max(e, c); }
      const dLat = Math.max(n - s, 0.002), dLng = Math.max(e - w, 0.002);
      s -= dLat * 0.1; n += dLat * 0.1; w -= dLng * 0.1; e += dLng * 0.1;
      const W = window.innerWidth, H = window.innerHeight;
      const desk = W > 820;
      const sheet = desk ? 0 : (document.getElementById('panel')?.offsetHeight || H * 0.56);
      // 보이는 영역: 데스크톱은 왼쪽 패널(416px)과 위쪽 바람 카드(100px) 제외, 모바일은 아래 시트 제외
      const visW = desk ? W - 416 : W, visH = desk ? H - 100 : H - sheet;
      const tx = desk ? 416 + visW / 2 : W / 2, ty = desk ? 100 + visH / 2 : visH / 2;
      // 애니메이션을 기다리지 않도록, '지금 화면의 축척'을 재서 필요한 확대 단계와 중심을 계산으로 구함
      try {
        const z0 = map.getZoom();
        const a = map.realToScreen(LL(s, w)), b = map.realToScreen(LL(n, e));
        const kx = Math.abs(b.x - a.x) / (e - w), ky = Math.abs(a.y - b.y) / (n - s); // 현재 줌의 도당 픽셀
        if (!(kx > 0) || !(ky > 0)) throw new Error('축척 측정 실패');
        const fit = Math.min(visW / (kx * (e - w)), visH / (ky * (n - s)));
        const z = Math.max(11, Math.min(18, z0 + Math.log2(fit)));
        const scale = Math.pow(2, z - z0);
        const cLat = (s + n) / 2, cLng = (w + e) / 2;
        // 경로 중심이 보이는 영역 가운데(tx, ty)에 오도록 지도 중심을 옮김
        const mLng = cLng - (tx - W / 2) / (kx * scale);
        const mLat = cLat + (ty - H / 2) / (ky * scale);
        map.setZoom(z);
        map.setCenter(LL(mLat, mLng));
      } catch {
        const bb = new T.LatLngBounds(); bb.extend(LL(s, w)); bb.extend(LL(n, e)); map.fitBounds(bb);
      }
    },
    panTo(lat, lng) { map.panTo(LL(lat, lng)); },
    getCenter() { return readLL(map.getCenter()); },
  };
  return api;
}

// ───────────── Leaflet 대체 ─────────────
function loadLeaflet() {
  if (window.L) return Promise.resolve();
  return new Promise((res, rej) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    document.head.appendChild(css);
    const s = document.createElement('script');
    s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
}

function leafletAdapter(elId) {
  const L = window.L;
  const bounds = L.latLngBounds([SEOUL.south, SEOUL.west], [SEOUL.north, SEOUL.east]);
  const map = L.map(elId, { zoomControl: false, maxBounds: bounds.pad(0.05), minZoom: 11 }).setView(SEOUL.center, 15);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap &copy; CARTO',
  }).addTo(map);
  return {
    kind: 'leaflet',
    onClick(fn) { map.on('click', (e) => fn(e.latlng.lat, e.latlng.lng)); },
    onMove(fn) { map.on('movestart', fn); },
    group() {
      const g = L.layerGroup().addTo(map);
      return {
        polyline(coords, o = {}) { return L.polyline(coords, { color: o.color, weight: o.weight, opacity: o.opacity ?? 1, interactive: false }).addTo(g); },
        marker(lat, lng, o = {}) {
          const [w, h] = o.size || [24, 24];
          const m = L.marker([lat, lng], { zIndexOffset: o.z || 0, icon: L.divIcon({ className: 'ymk', html: o.html, iconSize: [w, h], iconAnchor: o.anchor === 'bottom' ? [w / 2, h] : [w / 2, h / 2] }) });
          if (o.popup) m.bindPopup(o.popup);
          if (o.onClick) m.on('click', o.onClick);
          return m.addTo(g);
        },
        clear() { g.clearLayers(); },
        setVisible(v) { v ? map.addLayer(g) : map.removeLayer(g); },
      };
    },
    popup(lat, lng, html) { L.popup().setLatLng([lat, lng]).setContent(html).openOn(map); },
    closePopup() { map.closePopup(); },
    fitBounds(pts, pad = 60) {
      const desk = window.innerWidth > 820;
      map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [pad + (desk ? 400 : 0), pad], paddingBottomRight: [pad, pad + (desk ? 0 : window.innerHeight * 0.45)] });
    },
    panTo(lat, lng) { map.panTo([lat, lng]); },
    getCenter() { const c = map.getCenter(); return [c.lat, c.lng]; },
  };
}
