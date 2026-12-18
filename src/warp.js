// 카메라 영상 속 종이를 반듯한 격자(종이 좌표)로 펴기.
import { applyHomography } from './geometry.js';

export function toGray(rgba, w, h) {
  const out = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    out[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  }
  return out;
}

/** 종이 좌표 격자(gw x gh)로 다시 표본. H: 종이 좌표 -> 영상 좌표. 영상 밖은 흰색 */
export function warpToPaper(gray, W, H, Hm, a, gw, gh) {
  const out = new Uint8Array(gw * gh);
  for (let row = 0; row < gh; row++) {
    const py = (row + 0.5) / gh;
    for (let col = 0; col < gw; col++) {
      const px = (col + 0.5) / gw * a;
      const [u, v] = applyHomography(Hm, px, py);
      const x = u - 0.5, y = v - 0.5;
      if (x < 0 || y < 0 || x >= W - 1 || y >= H - 1) { out[row * gw + col] = 255; continue; }
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * W + x0;
      const top = gray[i] * (1 - fx) + gray[i + 1] * fx;
      const bot = gray[i + W] * (1 - fx) + gray[i + W + 1] * fx;
      out[row * gw + col] = top * (1 - fy) + bot * fy;
    }
  }
  return out;
}

/** 종이 비율에 맞는 분석 격자 크기 (긴 변 320칸) */
export function gridSize(a, long = 320) {
  return a >= 1 ? [long, Math.max(8, Math.round(long / a))] : [Math.max(8, Math.round(long * a)), long];
}
