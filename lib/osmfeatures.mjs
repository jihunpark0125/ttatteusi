// OSM 태그 → 따뜨시 데이터 규칙 (서버의 Overpass 경로와 서울 사전 구축 스크립트가 함께 사용)

export function buildingHeight(t) {
  const h = parseFloat(t.height);
  if (h > 0) return h;
  const lv = parseFloat(t['building:levels']);
  if (lv > 0) return lv * 3.3 + 1;
  if (['house', 'detached', 'garage', 'shed', 'hut', 'kiosk'].includes(t.building)) return 6;
  return 12; // 한국 도심 평균 근사(약 4층)
}

// 높이 정보가 실제로 있는 건물인지 (통계용)
export const hasRealHeight = (t) => parseFloat(t.height) > 0 || parseFloat(t['building:levels']) > 0;

export function isBuilding(t) {
  if (!t.building || t.building === 'roof' || t.building === 'no') return false;
  if (t.layer && +t.layer < 0) return false; // 지하 구조물
  return true;
}

const WALKABLE = /^(footway|pedestrian|path|steps|corridor|living_street|residential|service|unclassified|tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|trunk|trunk_link|track)$/;
export const PED_CLASSES = new Set(['footway', 'pedestrian', 'path', 'steps', 'corridor']);

// 보행 가능한 길이면 { indoor, steps, covered, major }, 아니면 null
export function walkWay(t) {
  if (!t.highway || !WALKABLE.test(t.highway)) return null;
  if (/^(no|private)$/.test(t.foot || '') || /^(no|private)$/.test(t.access || '')) return null;
  // 실내·지하: 보행자 전용 길이 터널·실내·지하층에 있을 때만 (차도 터널은 제외)
  const indoor = PED_CLASSES.has(t.highway) &&
    ((t.tunnel && t.tunnel !== 'no') || (t.indoor && t.indoor !== 'no') || (t.level || '').startsWith('-') || t.highway === 'corridor');
  // 인도가 따로 그려진 차도는 보행망에서 제외 (차도 중심선으로 대로를 무단횡단하는 경로 방지)
  const sep = [t.sidewalk, t['sidewalk:both'], t['sidewalk:left'], t['sidewalk:right']].includes('separate');
  if (sep && !PED_CLASSES.has(t.highway)) return { skipNetwork: true, indoor: indoor ? 1 : 0 };
  return {
    indoor: indoor ? 1 : 0,
    steps: t.highway === 'steps' ? 1 : 0,
    covered: t.covered === 'yes' || t.covered === 'arcade' ? 1 : 0,
    major: /^(trunk|primary|secondary)(_link)?$/.test(t.highway) ? 1 : 0,
  };
}

const SPOT_NAMES = { subway: '지하철 출입구', store24: '24시 편의점', shelter: '정류장 쉘터' };
// 온기 스팟이 되는 노드면 kind, 아니면 null
export function spotKind(t) {
  if (!t) return null;
  if (t.railway === 'subway_entrance') return 'subway';
  if (t.shop === 'convenience' && t.opening_hours === '24/7') return 'store24';
  if (t.amenity === 'shelter' || (t.highway === 'bus_stop' && t.shelter === 'yes')) return 'shelter';
  return null;
}
export const spotName = (kind, t) => {
  // 지하철 출입구는 대부분 이름 없이 번호(ref)만 있음 → "N번 출구" (역 이름은 서버에서 가까운 역으로 보강)
  if (kind === 'subway') return t.name ? (t.ref && !t.name.includes(t.ref) ? `${t.name} ${t.ref}번 출구` : t.name) : t.ref ? `${t.ref}번 출구` : SPOT_NAMES.subway;
  return t.name || t.ref || SPOT_NAMES[kind];
};
