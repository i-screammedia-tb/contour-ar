// 카메라 영상에서 흰 종이(사각형)의 네 꼭짓점을 찾는다.

/** 오츠 이진화 임계값과 두 집단의 밝기 차 */
function otsu(hist, total) {
  let sum = 0;
  for (let c = 0; c < 256; c++) sum += c * hist[c];
  let sumB = 0, wB = 0, best = -1, thr = 128, meanB = 0, meanF = 0;
  for (let c = 0; c < 256; c++) {
    wB += hist[c];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += c * hist[c];
    const mb = sumB / wB, mf = (sum - sumB) / wF;
    const between = wB * wF * (mb - mf) * (mb - mf);
    if (between > best) { best = between; thr = c; meanB = mb; meanF = mf; }
  }
  return { thr, contrast: meanF - meanB };
}

/** 정사각형 창(2r+1) 팽창/침식. 누적합으로 빠르게 계산. pad = 영상 밖 값 */
function morph(bin, w, h, r, dilate, pad) {
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  const full = 2 * r + 1;
  const acc = new Int32Array(Math.max(w, h) + 2 * r + 2);
  for (let y = 0; y < h; y++) {
    acc[0] = 0;
    for (let x = -r; x < w + r; x++) {
      const v = x < 0 || x >= w ? pad : bin[y * w + x];
      acc[x + r + 1] = acc[x + r] + v;
    }
    for (let x = 0; x < w; x++) {
      const s = acc[x + 2 * r + 1] - acc[x];
      tmp[y * w + x] = dilate ? (s > 0 ? 1 : 0) : (s === full ? 1 : 0);
    }
  }
  for (let x = 0; x < w; x++) {
    acc[0] = 0;
    for (let y = -r; y < h + r; y++) {
      const v = y < 0 || y >= h ? pad : tmp[y * w + x];
      acc[y + r + 1] = acc[y + r] + v;
    }
    for (let y = 0; y < h; y++) {
      const s = acc[y + 2 * r + 1] - acc[y];
      out[y * w + x] = dilate ? (s > 0 ? 1 : 0) : (s === full ? 1 : 0);
    }
  }
  return out;
}

/** 볼록 껍질 (monotone chain) */
function convexHull(points) {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cr(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cr(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** 볼록 다각형을 넓이가 가장 적게 늘어나도록 변을 합치며 사각형으로 줄이기 */
function reduceToQuad(hull) {
  const t = hull.slice();
  const tri = (a, b, c) => Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
  while (t.length > 4) {
    const n = t.length;
    let bestIdx = -1, bestArea = Infinity, bestPt = null;
    for (let i = 0; i < n; i++) {
      const p0 = t[(i + n - 1) % n], p1 = t[i], p2 = t[(i + 1) % n], p3 = t[(i + 2) % n];
      // p0->p1 연장선과 p3->p2 연장선의 교점으로 변 p1-p2를 없앤다
      const u = [p1[0] - p0[0], p1[1] - p0[1]];
      const m = [p2[0] - p3[0], p2[1] - p3[1]];
      const g = u[0] * m[1] - u[1] * m[0];
      if (Math.abs(g) < 1e-9) continue;
      const dx = p3[0] - p0[0], dy = p3[1] - p0[1];
      const s1 = (dx * m[1] - dy * m[0]) / g;
      const s2 = (dx * u[1] - dy * u[0]) / g;
      if (s1 < 1 || s2 < 1) continue;
      const q = [p0[0] + u[0] * s1, p0[1] + u[1] * s1];
      const area = tri(p1, q, p2);
      if (area < bestArea) { bestArea = area; bestIdx = i; bestPt = q; }
    }
    if (bestIdx < 0) {
      // 교점을 못 만들면 가장 납작한 꼭짓점을 지운다
      let k = 0, minA = Infinity;
      for (let i = 0; i < n; i++) {
        const a = tri(t[(i + n - 1) % n], t[i], t[(i + 1) % n]);
        if (a < minA) { minA = a; k = i; }
      }
      t.splice(k, 1);
    } else {
      const next = (bestIdx + 1) % n;
      t[bestIdx] = bestPt;
      t.splice(next, 1);
    }
  }
  return t;
}

/** 점들에 직선 맞추기 (주성분 방향) */
function fitLine(pts) {
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of pts) {
    const dx = p[0] - mx, dy = p[1] - my;
    sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
  }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { p: [mx, my], d: [Math.cos(ang), Math.sin(ang)] };
}

function intersect(l1, l2) {
  const den = l1.d[0] * l2.d[1] - l1.d[1] * l2.d[0];
  if (Math.abs(den) < 1e-9) return null;
  const dx = l2.p[0] - l1.p[0], dy = l2.p[1] - l1.p[1];
  const s = (dx * l2.d[1] - dy * l2.d[0]) / den;
  return [l1.p[0] + l1.d[0] * s, l1.p[1] + l1.d[1] * s];
}

function signedArea(poly) {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

function isConvexQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const s = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) > 0 ? 1 : -1;
    if (sign && s !== sign) return false;
    sign = s;
  }
  return true;
}

const minRGB = (r, g, b) => (r < g ? (r < b ? r : b) : g < b ? g : b);

/**
 * RGBA 영상에서 종이 찾기.
 * @returns {{corners:number[][], area:number}|null} corners: 왼쪽 위(x+y 최소)부터 시계 방향
 */
export function detectPaper(rgba, W, H, dbg) {
  // 1) 절반 크기 회색 영상 (RGB 중 최솟값: 흰 종이만 밝게 남는다)
  const w = W >> 1, h = H >> 1;
  const gray = new Uint8Array(w * h);
  const hist = new Uint32Array(256);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const i = (((y << 1) + (k >> 1)) * W + (x << 1) + (k & 1)) * 4;
        sum += minRGB(rgba[i], rgba[i + 1], rgba[i + 2]);
      }
      const v = sum >> 2;
      gray[y * w + x] = v;
      hist[v]++;
    }
  }
  const { thr, contrast } = otsu(hist, w * h);
  if (contrast < 45) return null;

  // 2) 이진화 + 닫기(선 지우기)
  let bin = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) bin[i] = gray[i] > thr ? 1 : 0;
  bin = morph(morph(bin, w, h, 3, true, 0), w, h, 3, false, 1);

  // 3) 구멍 메우기: 테두리에서 닿는 어두운 곳만 바깥으로 본다
  const outside = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let sp = 0;
  const push = (i) => { if (!bin[i] && !outside[i]) { outside[i] = 1; stack[sp++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (sp) {
    const i = stack[--sp], x = i % w, y = (i / w) | 0;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (y > 0) push(i - w);
    if (y < h - 1) push(i + w);
  }
  for (let i = 0; i < bin.length; i++) if (!outside[i]) bin[i] = 1;

  // 4) 가장 큰 밝은 덩어리
  const lab = new Int32Array(w * h);
  let bestLab = 0, bestArea = 0, nLab = 0;
  for (let i = 0; i < bin.length; i++) {
    if (!bin[i] || lab[i]) continue;
    nLab++;
    let area = 0;
    sp = 0;
    stack[sp++] = i;
    lab[i] = nLab;
    while (sp) {
      const j = stack[--sp];
      area++;
      const x = j % w, y = (j / w) | 0;
      if (x > 0 && bin[j - 1] && !lab[j - 1]) { lab[j - 1] = nLab; stack[sp++] = j - 1; }
      if (x < w - 1 && bin[j + 1] && !lab[j + 1]) { lab[j + 1] = nLab; stack[sp++] = j + 1; }
      if (y > 0 && bin[j - w] && !lab[j - w]) { lab[j - w] = nLab; stack[sp++] = j - w; }
      if (y < h - 1 && bin[j + w] && !lab[j + w]) { lab[j + w] = nLab; stack[sp++] = j + w; }
    }
    if (area > bestArea) { bestArea = area; bestLab = nLab; }
  }
  if (bestArea < w * h * 0.04) return null;
  if (dbg) {
    dbg.rowdump = (y) => {
      let s = '';
      for (let x = 40; x < 100; x++) s += lab[y * w + x] === bestLab ? '#' : bin[y * w + x] ? '+' : '.';
      return s;
    };
  }

  // 5) 경계 픽셀 (원래 해상도 좌표). 화면 테두리에 많이 닿으면 종이가 잘린 것
  const edge = [];
  let onBorder = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (lab[i] !== bestLab) continue;
      const border = x === 0 || y === 0 || x === w - 1 || y === h - 1;
      if (border) onBorder++;
      if (border || lab[i - 1] !== bestLab || lab[i + 1] !== bestLab || lab[i - w] !== bestLab || lab[i + w] !== bestLab) {
        edge.push([2 * x + 1, 2 * y + 1]);
      }
    }
  }
  if (onBorder > 4) return null;

  // 6) 볼록 껍질 -> 사각형 근사 -> 변마다 직선 맞추기
  const hull = convexHull(edge);
  if (hull.length < 4) return null;
  const quad = reduceToQuad(hull);
  if (signedArea(quad) < 0) quad.reverse();

  const lines = [];
  for (let k = 0; k < 4; k++) {
    const a = quad[k], b = quad[(k + 1) % 4];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    if (len < 40) return null;
    const ux = dx / len, uy = dy / len;
    const near = [];
    for (const p of edge) {
      const s = ((p[0] - a[0]) * ux + (p[1] - a[1]) * uy) / len;
      if (s < 0.1 || s > 0.9) continue;
      if (Math.abs((p[0] - a[0]) * uy - (p[1] - a[1]) * ux) < 5) near.push(p);
    }
    lines.push(near.length >= 6 ? fitLine(near) : { p: a, d: [ux, uy] });
  }
  const coarse = [];
  for (let k = 0; k < 4; k++) {
    const p = intersect(lines[(k + 3) % 4], lines[k]);
    if (!p) return null;
    coarse.push(p);
  }

  // 7) 원래 해상도에서 변을 가로질러 밝기 경계를 찾아 다시 맞추기 (서브픽셀)
  const sample = (x, y) => {
    x -= 0.5; y -= 0.5;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const px = (cx, cy) => {
      cx = cx < 0 ? 0 : cx >= W ? W - 1 : cx;
      cy = cy < 0 ? 0 : cy >= H ? H - 1 : cy;
      const i = (cy * W + cx) * 4;
      return minRGB(rgba[i], rgba[i + 1], rgba[i + 2]);
    };
    return (px(x0, y0) * (1 - fx) + px(x0 + 1, y0) * fx) * (1 - fy) + (px(x0, y0 + 1) * (1 - fx) + px(x0 + 1, y0 + 1) * fx) * fy;
  };
  const center = [0, 0];
  for (const p of coarse) { center[0] += p[0] / 4; center[1] += p[1] / 4; }

  const refined = [];
  for (let k = 0; k < 4; k++) {
    const a = coarse[k], b = coarse[(k + 1) % 4];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    let nx = -(dy / len), ny = dx / len;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    if ((center[0] - mx) * nx + (center[1] - my) * ny < 0) { nx = -nx; ny = -ny; } // 안쪽을 향하게
    const hits = [];
    const N = 24;
    for (let j = 0; j < N; j++) {
      const s = 0.1 + 0.8 * (j + 0.5) / N;
      const ox = a[0] + dx * s, oy = a[1] + dy * s;
      const prof = [];
      for (let k2 = -8; k2 <= 8; k2++) prof.push(sample(ox + nx * k2, oy + ny * k2));
      let dark = 0, bright = 0;
      for (let q = 0; q < 4; q++) { dark += prof[q]; bright += prof[16 - q]; }
      dark /= 4; bright /= 4;
      if (bright - dark < 25) continue;
      const mid = (bright + dark) / 2;
      let pos = null;
      for (let q = 1; q < prof.length; q++) {
        if (prof[q - 1] < mid && prof[q] >= mid) {
          pos = q - 1 + (mid - prof[q - 1]) / (prof[q] - prof[q - 1]) - 8 + 0.5;
          break;
        }
      }
      if (pos !== null) hits.push([ox + nx * (pos - 0.5), oy + ny * (pos - 0.5)]);
    }
    if (dbg) (dbg.cnt = dbg.cnt || []).push(hits.length);
    refined.push(hits.length >= 10 ? fitLine(hits) : lines[k]);
  }
  if (dbg) dbg.unref = coarse;

  const corners4 = [];
  for (let k = 0; k < 4; k++) {
    const p = intersect(refined[(k + 3) % 4], refined[k]);
    corners4.push(!p || Math.hypot(p[0] - coarse[k][0], p[1] - coarse[k][1]) > 12 ? coarse[k] : p);
  }

  // 8) 모양 검사
  if (!isConvexQuad(corners4)) return null;
  const area = signedArea(corners4);
  if (area < W * H * 0.04) return null;
  const side = [0, 1, 2, 3].map((k) => Math.hypot(corners4[(k + 1) % 4][0] - corners4[k][0], corners4[(k + 1) % 4][1] - corners4[k][1]));
  if (Math.max(side[0] / side[2], side[2] / side[0], side[1] / side[3], side[3] / side[1]) > 3.2) return null;

  // 9) 왼쪽 위 꼭짓점부터 시작하게 돌리기
  let start = 0, minSum = Infinity;
  for (let k = 0; k < 4; k++) {
    const s = corners4[k][0] + corners4[k][1];
    if (s < minSum) { minSum = s; start = k; }
  }
  const corners = [0, 1, 2, 3].map((k) => corners4[(start + k) % 4]);
  if (dbg) dbg.thr = thr;
  return { corners, area };
}
