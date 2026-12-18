// 펴진 종이 영상(회색) -> 펜 선 추출 -> 끊긴 선 잇기 -> 등고선 사이 영역에 높이 매기기 -> 그림자.
// 웹 워커(worker.js)에서 돌지만, 워커를 못 쓰면 메인 스레드에서도 그대로 쓴다. DOM에 의존하지 않는다.

/** 바다 높이(이보다 낮으면 바다) */
export const SEA_LEVEL = 0.04;
/** 가장 안쪽 등고선 안의 봉우리가 그 등고선보다 더 솟는 정도 */
export const PEAK = 0.9;

export const INK_PARAMS = {
  bgRadius: 7,   // 종이 밝기(배경) 추정 창 반지름
  strong: 0.55,  // 배경 대비 이만큼 어두우면 확실한 잉크
  weak: 0.74,    // 이 정도면 확실한 잉크에 붙어 있을 때만 잉크
  margin: 3,     // 종이 가장자리 무시 폭
  minInk: 16,    // 이보다 작은 잉크 조각은 먼지로 봄
  blobR: 7,      // 이보다 굵은 덩어리(손가락, 칠한 곳)는 지움
  bridgeR: 15,   // 끊긴 선 끝을 이어 줄 최대 거리
  minRegion: 28, // 이보다 작은 닫힌 영역은 무시
};

/** 분리형 최대/최소 필터 */
function minMaxFilter(src, w, h, r, isMax) {
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = isMax ? 0 : 255;
      const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
      for (let k = x0; k <= x1; k++) {
        const s = src[y * w + k];
        if (isMax ? s > v : s < v) v = s;
      }
      tmp[y * w + x] = v;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let v = isMax ? 0 : 255;
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      for (let k = y0; k <= y1; k++) {
        const s = tmp[k * w + x];
        if (isMax ? s > v : s < v) v = s;
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

/** 상자 흐림 (가장자리 값 연장) */
function boxBlur(src, w, h, r) {
  if (r < 1) return src;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  const n = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let k = -r; k <= r; k++) s += src[y * w + Math.min(w - 1, Math.max(0, k))];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = s / n;
      s += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let k = -r; k <= r; k++) s += tmp[Math.min(h - 1, Math.max(0, k)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = s / n;
      s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

/** 상자 흐림 3번으로 가우시안 근사 */
export function gaussBlur(src, w, h, sigma) {
  let wl = Math.floor(Math.sqrt(12 * sigma * sigma / 3 + 1));
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const m = Math.round((12 * sigma * sigma - 3 * wl * wl - 12 * wl - 9) / (-4 * wl - 4));
  let out = src;
  for (let i = 0; i < 3; i++) out = boxBlur(out, w, h, ((i < m ? wl : wu) - 1) / 2);
  return out === src ? Float32Array.from(src) : out;
}

/** 연결 요소 번호 매기기 (conn = 4 또는 8) */
function label(bin, w, h, conn) {
  const lab = new Int32Array(w * h);
  const areas = [0];
  const stack = new Int32Array(w * h);
  let count = 0;
  for (let i = 0; i < bin.length; i++) {
    if (!bin[i] || lab[i]) continue;
    count++;
    let sp = 0, area = 0;
    stack[sp++] = i;
    lab[i] = count;
    while (sp) {
      const j = stack[--sp];
      area++;
      const x = j % w, y = (j / w) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if ((!dx && !dy) || (conn === 4 && dx && dy)) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const k = yy * w + xx;
          if (bin[k] && !lab[k]) { lab[k] = count; stack[sp++] = k; }
        }
      }
    }
    areas.push(area);
  }
  return { lab, count, areas };
}

const INF = 1e12;

/** 1차원 제곱 거리 변환 (Felzenszwalb) */
function edt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s;
    for (;;) {
      const p = v[k];
      s = (f[q] + q * q - (f[p] + p * p)) / (2 * q - 2 * p);
      if (s <= z[k]) k--; else break;
    }
    k++;
    v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
  }
}

/** 유클리드 거리 변환: 각 칸에서 가장 가까운 bin=1 칸까지 거리. 없으면 1e6 */
export function distanceTransform(bin, w, h) {
  const g = new Float64Array(w * h);
  for (let i = 0; i < g.length; i++) g[i] = bin[i] ? 0 : INF;
  const n = Math.max(w, h);
  const f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = g[y * w + x];
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) g[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = g[y * w + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) g[y * w + x] = d[x];
  }
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = g[i] >= INF / 2 ? 1e6 : Math.sqrt(g[i]);
  return out;
}

/** 1) 펜 선만 골라내기 (그늘·주름·손가락 덩어리 제거) */
export function extractInk(gray, w, h, P = INK_PARAMS) {
  const bg = boxBlur(Float32Array.from(minMaxFilter(minMaxFilter(gray, w, h, P.bgRadius, true), w, h, P.bgRadius, false)), w, h, 4);
  const n = w * h;
  const strong = new Uint8Array(n), weak = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const b = bg[i];
    if (b < 45) continue;
    const ratio = gray[i] / b;
    if (ratio < P.weak) weak[i] = 1;
    if (ratio < P.strong) strong[i] = 1;
  }
  // 히스테리시스: 확실한 잉크에서 약한 잉크로 번져 나간다
  const ink = new Uint8Array(n);
  const stack = new Int32Array(n);
  let sp = 0;
  for (let i = 0; i < n; i++) if (strong[i]) { ink[i] = 1; stack[sp++] = i; }
  while (sp) {
    const i = stack[--sp], x = i % w, y = (i / w) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= w) continue;
        const k = yy * w + xx;
        if (weak[k] && !ink[k]) { ink[k] = 1; stack[sp++] = k; }
      }
    }
  }
  const m = P.margin;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (x < m || y < m || x >= w - m || y >= h - m) ink[y * w + x] = 0;
  }
  const L = label(ink, w, h, 8);
  for (let i = 0; i < n; i++) if (ink[i] && L.areas[L.lab[i]] < P.minInk) ink[i] = 0;

  // 굵은 덩어리(선이 아닌 것) 지우기
  const halfWidth = distanceTransform(ink.map((v) => (v ? 0 : 1)), w, h);
  let cores = null;
  for (let i = 0; i < n; i++) if (ink[i] && halfWidth[i] > P.blobR) (cores = cores || new Uint8Array(n))[i] = 1;
  if (cores) {
    const dCore = distanceTransform(cores, w, h);
    for (let i = 0; i < n; i++) if (ink[i] && dCore[i] <= P.blobR + 1.5) ink[i] = 0;
    const L2 = label(ink, w, h, 8);
    for (let i = 0; i < n; i++) if (ink[i] && L2.areas[L2.lab[i]] < P.minInk) ink[i] = 0;
  }
  return ink;
}

/** Zhang-Suen 세선화: 선을 1픽셀 뼈대로 */
function thin(bin, w, h) {
  const s = Uint8Array.from(bin);
  let changed = true, iter = 0;
  const del = [];
  while (changed && iter++ < 30) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      del.length = 0;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          if (!s[i]) continue;
          const p2 = s[i - w], p3 = s[i - w + 1], p4 = s[i + 1], p5 = s[i + w + 1];
          const p6 = s[i + w], p7 = s[i + w - 1], p8 = s[i - 1], p9 = s[i - w - 1];
          const nb = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (nb < 2 || nb > 6) continue;
          const trans = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
          if (trans !== 1) continue;
          if (pass === 0) {
            if (p2 * p4 * p6 !== 0 || p4 * p6 * p8 !== 0) continue;
          } else if (p2 * p4 * p8 !== 0 || p2 * p6 * p8 !== 0) continue;
          del.push(i);
        }
      }
      if (del.length) {
        changed = true;
        for (const i of del) s[i] = 0;
      }
    }
  }
  return s;
}

/** 3픽셀 굵기 직선 그리기 */
function drawLine(img, w, x0, y0, x1, y1) {
  const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) | 0 || 1;
  for (let k = 0; k <= n; k++) {
    const x = Math.round(x0 + (x1 - x0) * k / n), y = Math.round(y0 + (y1 - y0) * k / n);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) img[(y + dy) * w + x + dx] = 1;
  }
}

/** 뼈대에서 갈림길까지 maxLen 이하로 짧은 잔가지 지우기 */
function pruneSpurs(s, w, h, maxLen) {
  const nb8 = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
  const ring = [-w, -w + 1, 1, w + 1, w, w - 1, -1, -w - 1];
  const count = (i) => { let c = 0; for (const o of nb8) c += s[i + o]; return c; };
  const crossings = (i) => {
    let c = 0;
    for (let k = 0; k < 8; k++) if (!s[i + ring[k]] && s[i + ring[(k + 1) & 7]]) c++;
    return c;
  };
  for (let pass = 0; pass < 2; pass++) {
    const ends = [];
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (s[i] && count(i) === 1) ends.push(i);
    }
    for (const e of ends) {
      const path = [e];
      let cur = e, junction = false;
      for (let step = 0; step <= maxLen; step++) {
        let next = -1;
        for (const o of nb8) {
          const p = cur + o;
          if (s[p] && !path.includes(p)) { next = p; break; }
        }
        if (next < 0) break;
        if (crossings(next) >= 3) { junction = true; break; }
        cur = next;
        path.push(cur);
      }
      if (junction) for (const p of path) s[p] = 0;
    }
  }
}

/** 2) 끊긴 선 잇기: 뼈대 끝점에서 선이 나아가던 방향 앞쪽의 다른 선과 연결 */
export function bridgeGaps(ink, w, h, P = INK_PARAMS) {
  const s = thin(ink, w, h);
  pruneSpurs(s, w, h, 8);
  const out = Uint8Array.from(ink);
  const nb8 = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
  const count = (i) => { let c = 0; for (const o of nb8) c += s[i + o]; return c; };
  const R = P.bridgeR, m = P.margin + 5;
  const ends = [];
  for (let y = m; y < h - m; y++) for (let x = m; x < w - m; x++) {
    const i = y * w + x;
    if (s[i] && count(i) === 1) ends.push(i);
  }
  if (ends.length > 400) return out; // 너무 지저분하면 손대지 않는다

  const owner = new Int32Array(w * h).fill(-1);
  const reach = 3 * R;
  for (let g = 0; g < ends.length; g++) {
    const e = ends[g], ex = e % w, ey = (e / w) | 0;
    // 자기 선을 따라가며 표시 (자기 자신과는 잇지 않도록)
    const queue = [e];
    owner[e] = g;
    const dist = new Map([[e, 0]]);
    let qi = 0;
    const nearPts = [];
    while (qi < queue.length) {
      const z = queue[qi++], dz = dist.get(z);
      if (dz > reach) continue;
      if (qi === 1 || dz <= 12) nearPts.push([z, dz]);
      for (const o of nb8) {
        const j = z + o;
        if (s[j] && owner[j] !== g) { owner[j] = g; dist.set(j, dz + 1); queue.push(j); }
      }
    }
    // 선이 끝점을 향해 오던 방향 (8칸 뒤 점 -> 끝점)
    let bx = ex, by = ey, bd = -1;
    for (const [z, dz] of nearPts) if (dz <= 8 && dz > bd) { bd = dz; bx = z % w; by = (z / w) | 0; }
    let dx = ex - bx, dy = ey - by;
    const dl = Math.hypot(dx, dy);
    if (dl < 2) continue;
    dx /= dl; dy /= dl;
    let target = null, best = Infinity;
    for (let y = Math.max(1, ey - R); y <= Math.min(h - 2, ey + R); y++) {
      for (let x = Math.max(1, ex - R); x <= Math.min(w - 2, ex + R); x++) {
        const i = y * w + x;
        if (!s[i] || owner[i] === g) continue;
        const vx = x - ex, vy = y - ey, d = Math.hypot(vx, vy);
        if (d > R || d < 1.5 || (vx * dx + vy * dy) / d < 0.42) continue;
        if (d < best) { best = d; target = [x, y]; }
      }
    }
    if (target) drawLine(out, w, ex, ey, target[0], target[1]);
  }
  return out;
}

/**
 * 3) 높이 만들기. 선으로 나뉜 영역마다 "바다에서 몇 번 선을 넘었나"를 층으로 삼고,
 *    두 등고선 사이는 거리 비율로 매끈하게 잇는다.
 */
export function buildHeight(ink, w, h, P = INK_PARAMS) {
  const n = w * h;
  const free = new Uint8Array(n);
  for (let i = 0; i < n; i++) free[i] = ink[i] ? 0 : 1;
  const L = label(free, w, h, 4);

  // 종이 가장자리에 닿는 영역 = 바다(0번)
  const touchesEdge = new Uint8Array(L.count + 1);
  for (let x = 0; x < w; x++) { touchesEdge[L.lab[x]] = 1; touchesEdge[L.lab[(h - 1) * w + x]] = 1; }
  for (let y = 0; y < h; y++) { touchesEdge[L.lab[y * w]] = 1; touchesEdge[L.lab[y * w + w - 1]] = 1; }
  touchesEdge[0] = 0;
  const regionOf = new Int32Array(L.count + 1).fill(-1);
  let regions = 0;
  for (let b = 1; b <= L.count; b++) {
    if (touchesEdge[b]) regionOf[b] = 0;
    else if (L.areas[b] >= P.minRegion) regionOf[b] = ++regions;
  }

  // 선 위 픽셀과 작은 영역은 가까운 영역으로 채운다
  const reg = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  let qh = 0, qt = 0;
  for (let i = 0; i < n; i++) {
    if (ink[i]) continue;
    const r = regionOf[L.lab[i]];
    if (r >= 0) { reg[i] = r; queue[qt++] = i; }
  }
  while (qh < qt) {
    const i = queue[qh++], x = i % w, y = (i / w) | 0, r = reg[i];
    if (x > 0 && reg[i - 1] < 0) { reg[i - 1] = r; queue[qt++] = i - 1; }
    if (x < w - 1 && reg[i + 1] < 0) { reg[i + 1] = r; queue[qt++] = i + 1; }
    if (y > 0 && reg[i - w] < 0) { reg[i - w] = r; queue[qt++] = i - w; }
    if (y < h - 1 && reg[i + w] < 0) { reg[i + w] = r; queue[qt++] = i + w; }
  }
  for (let i = 0; i < n; i++) if (reg[i] < 0) reg[i] = 0;

  // 영역 이웃 관계
  const adj = Array.from({ length: regions + 1 }, () => new Set());
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, a = reg[i];
    if (x < w - 1) { const b = reg[i + 1]; if (a !== b) { adj[a].add(b); adj[b].add(a); } }
    if (y < h - 1) { const b = reg[i + w]; if (a !== b) { adj[a].add(b); adj[b].add(a); } }
  }

  // 바다에서부터 너비 우선으로 층 번호
  const depth = new Int32Array(regions + 1).fill(-1);
  depth[0] = 0;
  const order = [0];
  for (let k = 0; k < order.length; k++) {
    const a = order[k];
    for (const b of adj[a]) if (depth[b] < 0) { depth[b] = Math.min(12, depth[a] + 1); order.push(b); }
  }
  for (let b = 1; b <= regions; b++) if (depth[b] < 0) depth[b] = 1;
  let levels = 0;
  for (let b = 1; b <= regions; b++) levels = Math.max(levels, depth[b]);

  const height = new Float32Array(n);
  const land = new Uint8Array(n);
  const depthMap = new Int32Array(n);
  for (let i = 0; i < n; i++) { depthMap[i] = depth[reg[i]]; land[i] = depthMap[i] >= 1 ? 1 : 0; }

  // 바다: 해안에서 멀어질수록 깊어진다
  const dLand = distanceTransform(land, w, h);
  const fall = 0.09 * Math.max(w, h);
  for (let i = 0; i < n; i++) if (!land[i]) height[i] = -0.02 - 0.75 * (1 - Math.exp(-dLand[i] / fall));

  // 영역마다 경계 상자
  const box = Array.from({ length: regions + 1 }, () => [w, h, -1, -1]);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const bb = box[reg[y * w + x]];
    if (x < bb[0]) bb[0] = x;
    if (y < bb[1]) bb[1] = y;
    if (x > bb[2]) bb[2] = x;
    if (y > bb[3]) bb[3] = y;
  }

  for (let b = 1; b <= regions; b++) {
    const lv = depth[b], bb = box[b];
    const x0 = Math.max(0, bb[0] - 2), y0 = Math.max(0, bb[1] - 2);
    const x1 = Math.min(w - 1, bb[2] + 2), y1 = Math.min(h - 1, bb[3] + 2);
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const lower = new Uint8Array(bw * bh), upper = new Uint8Array(bw * bh);
    const lowerSet = new Set(), upperSet = new Set();
    for (const o of adj[b]) {
      if (depth[o] === lv - 1) lowerSet.add(o);
      else if (depth[o] === lv + 1) upperSet.add(o);
    }
    const hasUpper = upperSet.size > 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const r = reg[y * w + x], k = (y - y0) * bw + (x - x0);
      if (lowerSet.has(r)) lower[k] = 1;
      if (upperSet.has(r)) upper[k] = 1;
    }
    const dLow = distanceTransform(lower, bw, bh);
    const dUp = hasUpper ? distanceTransform(upper, bw, bh) : null;
    let maxLow = 1;
    if (!hasUpper) {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        if (reg[y * w + x] !== b) continue;
        const d = dLow[(y - y0) * bw + (x - x0)];
        if (d > maxLow && d < 1e5) maxLow = d;
      }
    }
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = y * w + x;
      if (reg[i] !== b) continue;
      const k = (y - y0) * bw + (x - x0);
      const a = Math.min(dLow[k], 1e4);
      if (hasUpper) {
        // 아래 등고선과 위 등고선 사이를 거리 비율로
        height[i] = lv - 1 + a / (a + dUp[k] + 1e-6);
      } else {
        // 꼭대기 영역: 둥근 봉우리
        const s = Math.min(1, a / maxLow);
        height[i] = lv - 1 + PEAK * s * (1.55 - 0.55 * s);
      }
    }
  }

  // 등고선 자리에는 정확한 높이를 핀으로 꽂아 둔다
  const pin = new Float32Array(n).fill(NaN);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, ra = reg[i];
    const pinPair = (j) => {
      const rb = reg[j];
      if (ra === rb) return;
      const da = depth[ra], db = depth[rb];
      if (Math.abs(da - db) !== 1) return;
      const v = Math.max(da, db) - 1;
      pin[i] = v;
      pin[j] = v;
    };
    if (x < w - 1) pinPair(i + 1);
    if (y < h - 1) pinPair(i + w);
  }

  let out = gaussBlur(height, w, h, 4.2);
  for (let i = 0; i < n; i++) if (!Number.isNaN(pin[i])) out[i] = out[i] * 0.3 + pin[i] * 0.7;
  out = gaussBlur(out, w, h, 2.6);
  let landPx = 0;
  for (let i = 0; i < n; i++) if (out[i] > SEA_LEVEL) landPx++;
  return { height: out, levels, regions, landPx, depthMap };
}

/** 햇빛 방향 (종이 좌표, z가 위) */
export const SUN_DIR = (() => {
  const v = [-0.52, 0.5, 0.62], l = Math.hypot(...v);
  return v.map((c) => c / l);
})();

/** 4) 그림자: 해 쪽으로 광선을 쏘아 더 높은 지형에 막히면 어둡게 (1=밝음) */
export function shadowMap(height, w, h, a, zScale) {
  const n = w * h;
  const z = new Float32Array(n);
  for (let i = 0; i < n; i++) z[i] = Math.max(height[i], SEA_LEVEL) * zScale;
  const unit = h;
  const lxy = Math.hypot(SUN_DIR[0], SUN_DIR[1]);
  const sx = SUN_DIR[0] / lxy, sy = SUN_DIR[1] / lxy, sz = SUN_DIR[2] / lxy;
  const steps = Math.round(0.4 * Math.max(w, h) / 1.5);
  const out = new Float32Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, z0 = z[i];
    let occ = 0;
    for (let k = 1; k <= steps; k++) {
      const px = x + sx * k * 1.5, py = y + sy * k * 1.5;
      if (px < 0 || py < 0 || px >= w - 1 || py >= h - 1) break;
      const ray = z0 + k * 1.5 / unit * sz;
      const ground = z[(py | 0) * w + (px | 0)];
      if (ground > ray) {
        const o = Math.min(1, (ground - ray) / 0.012);
        if (o > occ) occ = o;
        if (occ >= 1) break;
      }
    }
    out[i] = 1 - 0.88 * occ;
  }
  return gaussBlur(out, w, h, 1.4);
}

const MAX_Z = 0.08;
/** 층 수와 "산의 높이" 설정에 따른 세로 배율 */
export function zScaleFor(levels, exag) {
  return Math.min(MAX_Z * exag, 0.38 / (levels + PEAK));
}

/** 잉크 비교용 거친 격자 */
function coarseGrid(bin, w, h, cell) {
  const pw = Math.ceil(w / cell), ph = Math.ceil(h / cell);
  const d = new Uint8Array(pw * ph);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (bin[y * w + x]) d[((y / cell) | 0) * pw + ((x / cell) | 0)] = 1;
  return { d, pw, ph };
}

/** 두 거친 격자의 차이 칸 수 (한 칸 어긋남은 봐준다) */
function gridDiff(A, B) {
  const { pw, ph } = A;
  const dilate = (G) => {
    const o = new Uint8Array(pw * ph);
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
      if (!G.d[y * pw + x]) continue;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < pw && yy < ph) o[yy * pw + xx] = 1;
      }
    }
    return o;
  };
  const dA = dilate(A), dB = dilate(B);
  let m = 0, cells = 0;
  for (let i = 0; i < A.d.length; i++) {
    if (A.d[i]) { cells++; if (!dB[i]) m++; }
    if (B.d[i] && !dA[i]) m++;
  }
  return { m, cells: Math.max(cells, 1) };
}

/**
 * 분석기. 메시지를 받아 결과를 돌려준다.
 *  {type:'reset'}
 *  {type:'reshade', exag}                     -> {type:'shade', ...}
 *  {type:'analyze', id, gray, gw, gh, a, exag, force, wantInk} -> {type:'result', status:'unstable'|'same'|'terrain', ...}
 * 그림이 두 번 연속 비슷해야(손이 지나가는 중이 아니어야) 새 지형을 만든다.
 */
export function createAnalyzer() {
  const S = { prev: null, committed: null, lastHeight: null, gw: 0, gh: 0, a: 1, levels: 1 };
  return {
    reset() {
      S.prev = null;
      S.committed = null;
      S.lastHeight = null;
    },
    handle(msg) {
      if (msg.type === 'reset') {
        this.reset();
        return { type: 'reset' };
      }
      if (msg.type === 'reshade') {
        if (!S.lastHeight) return null;
        const zs = zScaleFor(S.levels, msg.exag);
        return { type: 'shade', shade: shadowMap(S.lastHeight, S.gw, S.gh, S.a, zs), gw: S.gw, gh: S.gh, zScale: zs };
      }
      const { gray, gw, gh, a } = msg;
      if (S.dimW !== gw || S.dimH !== gh) {
        S.prev = null;
        S.committed = null;
        S.dimW = gw;
        S.dimH = gh;
      }
      const t0 = performance.now();
      const ink = extractInk(gray, gw, gh);
      let inkCount = 0;
      for (let i = 0; i < ink.length; i++) inkCount += ink[i];
      const grid = coarseGrid(ink, gw, gh, 4);
      let stable = false;
      if (S.prev) {
        const { m, cells } = gridDiff(S.prev, grid);
        stable = m <= Math.max(2, 0.03 * cells);
      }
      S.prev = grid;
      if (!stable && !msg.force) return { type: 'result', id: msg.id, status: 'unstable', ms: performance.now() - t0 };
      if (S.committed) {
        const { m, cells } = gridDiff(S.committed, grid);
        if (m < Math.max(3, 0.01 * cells) && !msg.force) return { type: 'result', id: msg.id, status: 'same', ms: performance.now() - t0 };
      }
      const bridged = bridgeGaps(ink, gw, gh);
      const T = buildHeight(bridged, gw, gh);
      const zs = zScaleFor(T.levels, msg.exag || 1);
      const shade = shadowMap(T.height, gw, gh, a, zs);
      S.committed = grid;
      S.lastHeight = T.height;
      S.gw = gw;
      S.gh = gh;
      S.a = a;
      S.levels = T.levels;
      return {
        type: 'result', id: msg.id, status: 'terrain', gw, gh, a,
        height: T.height, shade, levels: T.levels, zScale: zs, regions: T.regions, landPx: T.landPx, inkCount,
        noLand: inkCount > 150 && T.landPx < 150,
        ink: msg.wantInk ? bridged : null,
        ms: performance.now() - t0,
      };
    },
  };
}
