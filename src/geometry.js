// 호모그래피, 카메라 자세 추정, 필터 등 기하 계산 모음.
// 종이 좌표계: 가로 0..a, 세로 0..1 (a = 종이 가로/세로 비). (0,1)이 화면의 왼쪽 위 꼭짓점에 대응한다.

/** 종이 네 꼭짓점 (왼쪽 위부터 시계 방향, 화면 기준) */
export function rectCorners(a) {
  return [[0, 1], [a, 1], [a, 0], [0, 0]];
}

/** 부분 피벗 가우스-조던 소거로 Ax=b 풀기 */
function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-12;
    for (let k = c; k <= n; k++) M[c][k] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c];
      if (f !== 0) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row) => row[n]);
}

/** 네 점 대응으로 3x3 호모그래피(행 우선 9원소) 구하기: src -> dst */
export function homography(src, dst) {
  const A = [], b = [];
  for (let k = 0; k < 4; k++) {
    const [x, y] = src[k], [u, v] = dst[k];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  return [...solveLinear(A, b), 1];
}

export function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

export function invert3(m) {
  const [a, b, c, d, e, f, g, h, k] = m;
  const A = e * k - f * h, B = -(d * k - f * g), C = d * h - e * g;
  const inv = 1 / (a * A + b * B + c * C);
  return [
    A * inv, -(b * k - c * h) * inv, (b * f - c * e) * inv,
    B * inv, (a * k - c * g) * inv, -(a * f - c * d) * inv,
    C * inv, -(a * h - b * g) * inv, (a * e - b * d) * inv,
  ];
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];

/** K^-1 · H 의 col번째 열 */
function unprojectCol(H, col, K) {
  const x = H[col], y = H[3 + col], w = H[6 + col];
  return [(x - K.cx * w) / K.fx, (y - K.cy * w) / K.fy, w];
}

/** 평면 호모그래피를 회전 r1,r2,r3 와 이동 t 로 분해 */
function decompose(H, K) {
  const c0 = unprojectCol(H, 0, K), c1 = unprojectCol(H, 1, K), c2 = unprojectCol(H, 2, K);
  let s = 2 / (norm(c0) + norm(c1));
  if (c2[2] * s < 0) s = -s;
  let r1 = scale(c0, s), r2 = scale(c1, s);
  const t = scale(c2, s);
  r1 = scale(r1, 1 / norm(r1));
  const d = dot(r2, r1);
  r2 = [r2[0] - d * r1[0], r2[1] - d * r1[1], r2[2] - d * r1[2]];
  r2 = scale(r2, 1 / norm(r2));
  const r3 = cross(r1, r2);
  const tilt = Math.acos(Math.max(-1, Math.min(1, -r3[2]))) * 180 / Math.PI;
  return { r1, r2, r3, t, tilt };
}

/** 화면 속 종이 꼭짓점 -> 카메라 자세 (tilt: 종이 법선과 시선의 각도, 도) */
export function poseFromCorners(corners, a, K) {
  const H = homography(rectCorners(a), corners);
  return { H, ...decompose(H, K) };
}

/** 소실점 조건으로 초점거리(픽셀) 추정. 종이가 기울어 보여야 값이 나온다. */
export function focalFromCorners(corners, cx, cy) {
  const H = homography(rectCorners(1), corners);
  const col = (c) => [H[c] - cx * H[6 + c], H[3 + c] - cy * H[6 + c]];
  const r = col(0), s = col(1);
  const w = H[6] * H[7];
  if (Math.abs(w) < 1e-12) return NaN;
  const f2 = -(r[0] * s[0] + r[1] * s[1]) / w;
  return f2 > 0 ? Math.sqrt(f2) : NaN;
}

/** 꼭짓점으로 종이 가로/세로 비 추정 */
export function aspectFromCorners(corners, K) {
  const H = homography(rectCorners(1), corners);
  return norm(unprojectCol(H, 0, K)) / norm(unprojectCol(H, 1, K));
}

/** 추정한 비율이 A4(√2)·레터·정사각형에 가까우면 그 값으로 맞춤 */
export function snapAspect(r) {
  const t = Math.max(r, 1 / r);
  for (const n of [1.4142, 1.2941, 1]) {
    if (Math.abs(t - n) / n < 0.05) return r >= 1 ? n : 1 / n;
  }
  return r;
}

/** One Euro 필터: 꼭짓점 떨림을 줄인다 */
export class OneEuroFilter {
  constructor(minCutoff = 1.4, beta = 0.06, dCutoff = 1) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = null;
    this.dx = 0;
    this.t = null;
  }
  static alpha(cutoff, dt) {
    return 1 / (1 + 1 / (2 * Math.PI * cutoff) / dt);
  }
  reset() {
    this.x = null;
    this.t = null;
    this.dx = 0;
  }
  filter(x, t) {
    if (this.x === null) {
      this.x = x; this.t = t; this.dx = 0;
      return x;
    }
    const dt = Math.max(0.001, t - this.t);
    this.t = t;
    const rawDx = (x - this.x) / dt;
    this.dx += OneEuroFilter.alpha(this.dCutoff, dt) * (rawDx - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuroFilter.alpha(cutoff, dt) * (x - this.x);
    return this.x;
  }
}

/** 자세(OpenCV 좌표: y 아래, z 앞) -> three.js 모델뷰 행렬(열 우선 16원소, y 위, z 뒤) */
export function poseToMatrix(pose) {
  const flip = (v) => [v[0], -v[1], -v[2]];
  const a = flip(pose.r1), b = flip(pose.r2), c = flip(pose.r3);
  const t = [pose.t[0], -pose.t[1], -pose.t[2]];
  return [a[0], a[1], a[2], 0, b[0], b[1], b[2], 0, c[0], c[1], c[2], 0, t[0], t[1], t[2], 1];
}
