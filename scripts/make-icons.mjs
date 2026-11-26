// 앱 아이콘·공유 미리보기 PNG 생성 (의존성 없음): node scripts/make-icons.mjs
// 로고 = 해(주황 원) + 물결(파란 선) — index.html 로고 SVG와 같은 모양
import fs from 'node:fs';
import zlib from 'node:zlib';

const BG = [255, 246, 229], SUN = [255, 176, 46], WAVE = [31, 111, 235];

function png(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// 로고 좌표계 32×32 (원 중심 16,12.5 반지름 6.2 / 물결 x 4→28, 굵기 2.6)
const wave = Array.from({ length: 241 }, (_, i) => { const x = 4 + (24 * i) / 240; return [x, 24.5 - 2.4 * Math.sin((Math.PI * (x - 4)) / 12)]; });
function draw(w, h, cx, cy, size) { // size: 로고 32칸이 차지하는 픽셀
  const buf = Buffer.alloc(w * h * 3);
  const s = size / 32, ox = cx - size / 2, oy = cy - size / 2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const u = (x + 0.5 - ox) / s, v = (y + 0.5 - oy) / s, aa = 0.75 / s; // 반 픽셀 안티에일리어싱
    let col = BG;
    const blend = (c, cov) => { if (cov > 0) col = col.map((b, k) => b + (c[k] - b) * Math.min(1, cov)); };
    blend(SUN, 0.5 - (Math.hypot(u - 16, v - 12.5) - 6.2) / (2 * aa));
    if (u > 2 && u < 30 && v > 19 && v < 30) {
      let d = Infinity; for (const [px, py] of wave) d = Math.min(d, Math.hypot(u - px, v - py));
      blend(WAVE, 0.5 - (d - 1.3) / (2 * aa));
    }
    const i = (y * w + x) * 3; buf[i] = col[0]; buf[i + 1] = col[1]; buf[i + 2] = col[2];
  }
  return png(w, h, buf);
}

const out = new URL('../public/icons/', import.meta.url);
fs.mkdirSync(out, { recursive: true });
// 아이콘: 로고를 가운데 70% 크기로 (마스크 아이콘 안전 영역 안)
for (const n of [192, 512, 180]) fs.writeFileSync(new URL(n === 180 ? 'apple-touch-icon.png' : `icon-${n}.png`, out), draw(n, n, n / 2, n / 2, n * 0.7));
// 공유 미리보기 1200×630 (제목·설명은 og:title/description 글자로 표시됨)
fs.writeFileSync(new URL('og.png', out), draw(1200, 630, 600, 315, 420));
console.log('public/icons/ 에 생성:', fs.readdirSync(out).join(', '));
