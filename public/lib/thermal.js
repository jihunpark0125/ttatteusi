// 따뜨시 추위 모델 — "얼마나 춥게 느끼나(UTCI)" × "밖에 있는 시간" = 추위 점수
import { utci } from './utci.js';

const RAD = Math.PI / 180;

// ───────────── 평균복사온도 (햇볕의 효과) ─────────────
// ASHRAE 55-2017 Appendix C "SolarCal" 방식: 사람이 받는 태양 복사를 평균복사온도 상승분으로 환산.
// 주변 표면 온도는 기온과 같다고 가정(Tmrt 기준값 = 기온) 후 태양 복사만 더함.
const F_EFF = 0.725;      // 서 있는/걷는 사람의 유효 복사 면적 비율
const H_R = 6.012;        // 복사 열전달계수 (W/m²K)
const ALPHA_SW = 0.67;    // 옷·피부의 단파(햇빛) 흡수율 (보통 색 옷)
const ALPHA_LW = 0.95;    // 장파 흡수율
const ALBEDO = 0.2;       // 지면 반사율 (눈 쌓이면 0.6 이상)

// 서 있는 사람의 태양 투영면적 비율 (Fanger 근사), 태양고도 deg
export function projectedAreaFactor(altDeg) {
  if (altDeg <= 0) return 0;
  return 0.308 * Math.cos(RAD * altDeg * (0.998 - (altDeg * altDeg) / 50000));
}

// rad: { ghi(수평면 전천일사), dni(직달), dhi(산란) } W/m²
// sunFrac: 직사광을 받는 비율 (양지 1, 건물 그늘 0, 그늘 여부를 모르면 0.5)
// skyView: 하늘이 보이는 비율 (양옆이 막힌 골목 0.5 ~ 트인 곳 0.8)
export function meanRadiantTemp(ta, altDeg, rad, sunFrac, skyView = 0.7, albedo = ALBEDO) {
  if (!rad || altDeg <= 0) return ta;
  const fp = projectedAreaFactor(altDeg);
  const diffuse = 0.5 * F_EFF * skyView * (rad.dhi + rad.ghi * albedo);
  const direct = fp * rad.dni * Math.min(1, Math.max(0, sunFrac));
  const erf = (diffuse + direct) * (ALPHA_SW / ALPHA_LW);
  return ta + erf / (F_EFF * H_R);
}

// 일사 관측값이 없을 때(시뮬레이션 등) 쓰는 맑은 날 추정 + 구름 보정
// Haurwitz 맑은 하늘 모델 + Kasten–Czeplak 구름 감쇠
export function estimateRadiation(altDeg, cloudPct) {
  if (altDeg <= 0) return { ghi: 0, dni: 0, dhi: 0 };
  const s = Math.sin(altDeg * RAD);
  const clear = 1098 * s * Math.exp(-0.057 / s);
  const c = Math.min(1, Math.max(0, cloudPct / 100));
  const ghi = clear * (1 - 0.75 * Math.pow(c, 3.4));
  const kd = Math.min(1, 0.15 + 0.75 * c); // 산란 비율: 맑으면 낮고 흐리면 높음
  const dhi = ghi * kd;
  return { ghi, dhi, dni: Math.max(0, (ghi - dhi) / s) };
}

// ───────────── 체감온도 (UTCI) ─────────────
// windMs10: 기상 관측 10m 풍속, localFactor: 건물로 인한 국지 풍속 배율(차폐 <1, 빌딩풍 >1)
// UTCI는 10m 풍속을 입력으로 받으므로 "국지 보정된 10m 상당 풍속"을 넣음
export function feelTemp({ ta, rh, windMs10, localFactor = 1, altDeg, rad, sunFrac = 1, skyView }) {
  const tmrt = meanRadiantTemp(ta, altDeg, rad, sunFrac, skyView);
  return utci(ta, tmrt, windMs10 * localFactor, rh ?? 60);
}

// ───────────── 추위 점수 ─────────────
// UTCI 9°C 이상은 추위 스트레스 없음(공식 구간) → 그보다 낮은 만큼 × 분 × 활동 보정
export const COMFORT_UTCI = 9;
// 활동 보정 (가정값 — 실측 보정 필요): UTCI는 '시속 4km 걷기' 기준이라 서 있으면 더 춥게 느낌
export const ACTIVITY = {
  walk: 1.0,        // 걷기 (UTCI 기준 상태)
  stand: 1.5,       // 서서 기다리기: 대사량 감소 → 더 추움
  heatedSeat: 0.5,  // 켜진 온열의자에 앉아 기다리기: 접촉 난방
  shelter: 1.2,     // 바람막이 쉘터 안에서 서서 기다리기 (바람은 별도 반영)
  indoor: 0,        // 실내·지하·차량 안
};

export function coldScore(utciC, minutes, activity = 'walk') {
  const k = ACTIVITY[activity] ?? 1;
  return Math.max(0, COMFORT_UTCI - utciC) * minutes * k;
}

// "밖에서 추운 시간": UTCI 0°C 미만(중간 추위 이상)인 바깥 시간(분)
export const COLD_MINUTE_UTCI = 0;
