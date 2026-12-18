// 체험 모드: 카메라 없이, 등고선이 한 줄씩 그려지는 종이를 움직이는 카메라로 찍은 것처럼 합성한다.
// 이 합성 영상도 실제 카메라 영상과 똑같이 인식 파이프라인을 거친다.
import { invert3 } from './geometry.js';

/** 시드 고정 난수 (mulberry32 계열) */
export function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let e = s;
    e = Math.imul(e ^ (e >>> 15), e | 1);
    e ^= e + Math.imul(e ^ (e >>> 7), e | 61);
    return ((e ^ (e >>> 14)) >>> 0) / 4294967296;
  };
}

/** 64x64 반복 값 노이즈 */
function valueNoise(seed) {
  const rnd = seededRandom(seed), N = 64, table = new Float32Array(N * N);
  for (let i = 0; i < table.length; i++) table[i] = rnd();
  const sm = (t) => t * t * (3 - 2 * t);
  return (x, y) => {
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = sm(x - x0), fy = sm(y - y0);
    const i00 = (x0 & 63) + (y0 & 63) * N, i10 = ((x0 + 1) & 63) + (y0 & 63) * N;
    const i01 = (x0 & 63) + ((y0 + 1) & 63) * N, i11 = ((x0 + 1) & 63) + ((y0 + 1) & 63) * N;
    return (table[i00] * (1 - fx) + table[i10] * fx) * (1 - fy) + (table[i01] * (1 - fx) + table[i11] * fx) * fy;
  };
}

/** 종이 중심을 바라보는 카메라 자세 (tilt: 수직에서 기운 각, az: 방위각, roll: 화면 회전, 모두 도) */
export function orbitPose(a, dist, tiltDeg, azDeg, rollDeg = 0) {
  const tl = tiltDeg * Math.PI / 180, az = azDeg * Math.PI / 180;
  const target = [a / 2, 0.5, 0];
  const eye = [
    target[0] + dist * Math.sin(tl) * Math.cos(az),
    target[1] + dist * Math.sin(tl) * Math.sin(az),
    dist * Math.cos(tl),
  ];
  let fwd = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const fl = Math.hypot(...fwd);
  fwd = fwd.map((v) => v / fl);
  const rl = rollDeg * Math.PI / 180;
  let up = [-Math.sin(rl), Math.cos(rl), 0];
  const d = up[0] * fwd[0] + up[1] * fwd[1] + up[2] * fwd[2];
  up = [up[0] - d * fwd[0], up[1] - d * fwd[1], up[2] - d * fwd[2]];
  const ul = Math.hypot(...up);
  up = up.map((v) => v / ul);
  const down = up.map((v) => -v);
  const right = [
    down[1] * fwd[2] - down[2] * fwd[1],
    down[2] * fwd[0] - down[0] * fwd[2],
    down[0] * fwd[1] - down[1] * fwd[0],
  ];
  const R = [right, down, fwd]; // 행: 카메라 x(오른쪽), y(아래), z(앞)
  const t = R.map((row) => -(row[0] * eye[0] + row[1] * eye[1] + row[2] * eye[2]));
  return {
    r1: [R[0][0], R[1][0], R[2][0]],
    r2: [R[0][1], R[1][1], R[2][1]],
    r3: [R[0][2], R[1][2], R[2][2]],
    t,
  };
}

/** 자세 + 내부값 -> 종이 좌표에서 영상 좌표로 가는 호모그래피 */
function poseToHomography(pose, K) {
  const proj = (v) => [K.fx * v[0] + K.cx * v[2], K.fy * v[1] + K.cy * v[2], v[2]];
  const c1 = proj(pose.r1), c2 = proj(pose.r2);
  const c3 = [K.fx * pose.t[0] + K.cx * pose.t[2], K.fy * pose.t[1] + K.cy * pose.t[2], pose.t[2]];
  return [c1[0], c2[0], c3[0], c1[1], c2[1], c3[1], c1[2], c2[2], c3[2]];
}

/** 가상 종이: 봉우리 몇 개로 만든 높이장의 등고선을 펜 선처럼 그린다 */
export class DemoPaper {
  constructor({ seed = 3, a = 1.4142, thick = 0.024, PH = 900 } = {}) {
    this.a = a;
    this.seed = seed;
    this.thick = thick; // 선 굵기 (종이 세로 대비)
    const rnd = seededRandom(seed);
    this.bumps = [
      { x: 0.32 * a, y: 0.52, A: 1, s: 0.18 },
      { x: 0.43 * a, y: 0.46, A: 0.85, s: 0.13 },
      { x: 0.66 * a, y: 0.36, A: 0.8, s: 0.14 },
      { x: 0.8 * a, y: 0.74, A: 0.34, s: 0.08 },
    ];
    this.levels = [0.12, 0.3, 0.5, 0.72, 0.9];
    this.shown = 5;   // 지금까지 그려진 등고선 수
    this.gaps = [];   // {x, y, r}: 선을 일부러 끊어 볼 곳
    this.hand = null; // {x, y, rx, ry}: 손 그림자
    this.shadow = true;
    this.noiseA = valueNoise(seed + 1);
    this.noiseB = valueNoise(seed + 2);
    this.noiseC = valueNoise(seed + 3);
    this.creases = Array.from({ length: 3 }, () => {
      const x = rnd() * a, y = rnd(), ang = rnd() * Math.PI, w = 0.004 + rnd() * 0.004, amp = 0.05 + rnd() * 0.05;
      return { x, y, ang, w, amp };
    });
    this.PH = PH;
    this.PW = Math.round(PH * a);
    this.build();
  }

  field(x, y) {
    const u = x + 0.035 * Math.sin(9.1 * y + 1.3) + 0.02 * Math.sin(17 * x + 0.4);
    const v = y + 0.035 * Math.sin(7.7 * x + 2.1) + 0.02 * Math.sin(15 * y + 1.1);
    let s = 0;
    for (const b of this.bumps) {
      const dx = u - b.x, dy = v - b.y;
      s += b.A * Math.exp(-(dx * dx + dy * dy) / (2 * b.s * b.s));
    }
    return s;
  }

  build() {
    const { PW, PH, a } = this;
    if (!this.layers) {
      this.layers = this.levels.map(() => new Float32Array(PW * PH));
      const eps = 0.002;
      for (let r = 0; r < PH; r++) {
        const y = (r + 0.5) / PH;
        for (let c = 0; c < PW; c++) {
          const x = (c + 0.5) / PW * a;
          const f = this.field(x, y);
          const gx = (this.field(x + eps, y) - this.field(x - eps, y)) / (2 * eps);
          const gy = (this.field(x, y + eps) - this.field(x, y - eps)) / (2 * eps);
          const g = Math.hypot(gx, gy) + 1e-6;
          const width = this.thick * (0.8 + 0.4 * this.noiseA(x * 6, y * 6));
          for (let k = 0; k < this.levels.length; k++) {
            const dist = Math.abs(f - this.levels[k]) / g;
            this.layers[k][r * PW + c] = Math.min(1, Math.max(0, (width / 2 - dist) / 0.0016 + 0.5));
          }
        }
      }
    }
    this.ink = new Float32Array(PW * PH);
    for (let k = 0; k < this.shown; k++) {
      const L = this.layers[k];
      for (let i = 0; i < L.length; i++) if (L[i] > this.ink[i]) this.ink[i] = L[i];
    }
    for (const g of this.gaps) {
      for (let r = 0; r < PH; r++) for (let c = 0; c < PW; c++) {
        if (Math.hypot((c + 0.5) / PW * a - g.x, (r + 0.5) / PH - g.y) < g.r) this.ink[r * PW + c] = 0;
      }
    }
  }

  setShown(n) {
    if (n !== this.shown) {
      this.shown = n;
      this.build();
    }
  }

  /** 종이 결, 접힌 자국, 그늘 */
  paperShade(x, y, t = 0) {
    let s = 0.93 + 0.06 * (this.noiseA(x * 3, y * 3) - 0.5) + 0.07 * (this.noiseB(x * 11, y * 11) - 0.5);
    for (const c of this.creases) {
      const dx = x - c.x, dy = y - c.y;
      const l = dx * Math.sin(c.ang) - dy * Math.cos(c.ang);
      s -= c.amp * Math.exp(-((l / c.w) ** 2)) - 0.5 * c.amp * Math.exp(-(((l - 0.02) / 0.02) ** 2));
    }
    if (this.shadow) {
      const cx = 0.2 * this.a + 0.1 * Math.sin(t * 0.3);
      s *= 1 - 0.28 * Math.exp(-((x - cx) ** 2 / (2 * 0.22 ** 2) + (y - 0.75) ** 2 / (2 * 0.2 ** 2)));
    }
    return s;
  }

  /** out(RGBA) 에 W x H 카메라 영상을 그린다 */
  render(out, W, H, pose, K, t = 0) {
    const Hm = poseToHomography(pose, K);
    const inv = invert3(Hm);
    const { PW, PH, a, ink } = this;
    const pxPerUnit = K.fx / pose.t[2];
    const rnd = seededRandom(1234 + ((t * 30) | 0)); // 센서 잡음
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const u = x + 0.5, v = y + 0.5;
        const w = inv[6] * u + inv[7] * v + inv[8];
        const px = (inv[0] * u + inv[1] * v + inv[2]) / w;
        const py = (inv[3] * u + inv[4] * v + inv[5]) / w;
        const edge = Math.min(px, a - px, py, 1 - py) * pxPerUnit; // 종이 가장자리까지 거리(픽셀)
        const noise = (rnd() - 0.5) * 6;
        let R, G, B;
        if (edge < -1) {
          // 어두운 책상
          const d = 26 + 8 * this.noiseC(x * 0.08, y * 0.08);
          R = d + noise; G = d + noise; B = d + 2 + noise;
        } else {
          const fx = px / a * PW - 0.5, fy = py * PH - 0.5;
          const ix = Math.max(0, Math.min(PW - 2, Math.floor(fx)));
          const iy = Math.max(0, Math.min(PH - 2, Math.floor(fy)));
          const ax = Math.min(1, Math.max(0, fx - ix)), ay = Math.min(1, Math.max(0, fy - iy));
          const i = iy * PW + ix;
          const k = (ink[i] * (1 - ax) + ink[i + 1] * ax) * (1 - ay) + (ink[i + PW] * (1 - ax) + ink[i + PW + 1] * ax) * ay;
          const sh = this.paperShade(px, py, t);
          let pr = 236 * sh, pg = 234 * sh, pb = 228 * sh;
          pr = pr * (1 - k) + 36 * k;
          pg = pg * (1 - k) + 36 * k;
          pb = pb * (1 - k) + 40 * k;
          if (this.hand) {
            const hx = (px - this.hand.x) / this.hand.rx, hy = (py - this.hand.y) / this.hand.ry, d2 = hx * hx + hy * hy;
            if (d2 < 1) {
              const m = Math.min(1, (1 - d2) * 6);
              pr = pr * (1 - m) + 190 * sh * m;
              pg = pg * (1 - m) + 130 * sh * m;
              pb = pb * (1 - m) + 105 * sh * m;
            }
          }
          const cov = Math.min(1, Math.max(0, edge + 0.5)); // 가장자리 안티에일리어싱
          const bg = 26;
          R = (pr + noise) * cov + (bg + noise) * (1 - cov);
          G = (pg + noise) * cov + (bg + noise) * (1 - cov);
          B = (pb + noise) * cov + (bg + 2 + noise) * (1 - cov);
        }
        const o = (y * W + x) * 4;
        out[o] = R;
        out[o + 1] = G;
        out[o + 2] = B;
        out[o + 3] = 255;
      }
    }
  }
}
