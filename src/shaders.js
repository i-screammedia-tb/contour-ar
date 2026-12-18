// 지형 셰이더. 높이·그림자는 반정밀도 텍스처 두 장(A: 이전, B: 새 지형)에 담아 uMix로 부드럽게 바꾼다.
import { SEA_LEVEL } from './terrain.js';

const SEA = SEA_LEVEL.toFixed(3);

export const terrainVertex = /* glsl */ `
precision highp float;
uniform sampler2D uTexA, uTexB;
uniform float uMix, uScale;
varying vec2 vUv;
varying vec3 vLocal;
void main() {
  vUv = uv;
  vec4 fa = texture2D(uTexA, uv), fb = texture2D(uTexB, uv);
  float h = mix(fa.r + fa.b, fb.r + fb.b, uMix);
  float z = max(h, ${SEA}) * uScale;
  vec3 p = vec3(position.xy, z);
  vLocal = p;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}`;

export const terrainFragment = /* glsl */ `
precision highp float;
uniform sampler2D uTexA, uTexB;
uniform float uMix, uScale, uTime, uAlpha, uTint;
uniform vec2 uTexel, uWorld;
uniform vec3 uSun, uCam;
varying vec2 vUv;
varying vec3 vLocal;
const float SEA = ${SEA};

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) { float s = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { s += a * vnoise(p); p *= 2.03; a *= 0.5; } return s; }
vec3 lin(vec3 c) { return pow(c, vec3(2.2)); }
// R=높이 상위, B=높이 하위(반정밀도 부동소수의 계단 현상을 막기 위해 둘로 나눠 저장)
vec4 field(vec2 uv) { vec4 f = mix(texture2D(uTexA, uv), texture2D(uTexB, uv), uMix); f.r += f.b; return f; }

vec3 palette(float e) {
  // 해안 모래 -> 연한 올리브 -> 초록 -> 짙은 숲 -> 이끼 낀 바위 -> 회색 바위
  vec3 c0 = vec3(0.80, 0.72, 0.52);
  vec3 c1 = vec3(0.52, 0.57, 0.27);
  vec3 c2 = vec3(0.30, 0.45, 0.19);
  vec3 c3 = vec3(0.17, 0.31, 0.14);
  vec3 c4 = vec3(0.36, 0.39, 0.27);
  vec3 c5 = vec3(0.62, 0.60, 0.56);
  vec3 c = mix(c0, c1, smoothstep(0.00, 0.14, e));
  c = mix(c, c2, smoothstep(0.14, 0.38, e));
  c = mix(c, c3, smoothstep(0.38, 0.62, e));
  c = mix(c, c4, smoothstep(0.62, 0.82, e));
  c = mix(c, c5, smoothstep(0.82, 1.00, e));
  return c;
}

void main() {
  vec4 F = field(vUv);
  float h = F.r;
  float shade = F.g;
  vec2 q = vUv * uWorld;               // 종이 좌표(세로 1)
  vec3 V = normalize(uCam - vLocal);
  vec3 col;

  if (h > SEA) {
    // ----- 땅 -----
    float hl = max(field(vUv - vec2(uTexel.x, 0.0)).r, SEA), hr = max(field(vUv + vec2(uTexel.x, 0.0)).r, SEA);
    float hd = max(field(vUv - vec2(0.0, uTexel.y)).r, SEA), hu = max(field(vUv + vec2(0.0, uTexel.y)).r, SEA);
    float dzdx = (hr - hl) / (2.0 * uTexel.x * uWorld.x) * uScale;
    float dzdy = (hu - hd) / (2.0 * uTexel.y * uWorld.y) * uScale;
    float slope = length(vec2(dzdx, dzdy));
    vec3 n = normalize(vec3(-dzdx, -dzdy, 1.0));

    float nz = fbm(q * 46.0);
    float nz2 = fbm(q * 150.0 + 7.3);
    float e = clamp(h / uTint + (nz - 0.5) * 0.12, 0.0, 1.0);
    vec3 alb = palette(e);
    // 식생 얼룩
    alb *= 0.82 + 0.36 * nz2;
    // 해안 모래: 낮고 완만한 곳
    float sand = (1.0 - smoothstep(0.03, 0.34 + (nz - 0.5) * 0.2, h)) * (1.0 - smoothstep(0.7, 1.4, slope));
    alb = mix(alb, vec3(0.80, 0.72, 0.52) * (0.9 + 0.2 * nz2), sand);
    // 가파른 곳은 바위
    float rock = smoothstep(0.80, 1.55, slope + (nz - 0.5) * 0.45) * (1.0 - sand);
    float ridge = 1.0 - abs(2.0 * fbm(q * 70.0 + 3.1) - 1.0);
    vec3 rockCol = mix(vec3(0.27, 0.25, 0.22), vec3(0.52, 0.49, 0.44), 0.45 * ridge + 0.55 * nz2);
    alb = mix(alb, rockCol, rock);
    // 작은 요철(법선 흔들기): 바위와 높은 곳에서 더 강하게
    float b0 = fbm(q * 120.0);
    vec2 g = vec2(fbm(q * 120.0 + vec2(0.012, 0.0)) - b0, fbm(q * 120.0 + vec2(0.0, 0.012)) - b0) / 0.012;
    float amp = 0.011 * (0.30 + rock * 2.4 + e * 0.8);
    n = normalize(n + vec3(-g * amp, 0.0));

    vec3 A = lin(alb);
    float diff = max(dot(n, uSun), 0.0);
    vec3 amb = mix(lin(vec3(0.34, 0.36, 0.40)), lin(vec3(0.62, 0.70, 0.82)), n.z * 0.5 + 0.5) * 0.45;
    float cav = 0.78 + 0.22 * smoothstep(0.0, 0.5, h);   // 낮은 곳은 조금 어둡게
    col = A * (amb * cav + lin(vec3(1.0, 0.93, 0.80)) * 1.12 * diff * shade);
    // 해안 젖은 모래
    col *= mix(1.0, 0.82, sand * (1.0 - smoothstep(0.02, 0.09, h)));
  } else {
    // ----- 바다 -----
    float depth = SEA - h;
    float dn = clamp(depth / 0.75, 0.0, 1.0);
    vec3 shallow = vec3(0.62, 0.88, 0.90), mid = vec3(0.34, 0.68, 0.92), deep = vec3(0.17, 0.46, 0.77);
    vec3 w = mix(shallow, mid, smoothstep(0.0, 0.22, dn));
    w = mix(w, deep, smoothstep(0.22, 1.0, dn));
    float sandSee = 1.0 - smoothstep(0.0, 0.10, depth);
    w = mix(w, vec3(0.76, 0.72, 0.56), sandSee * 0.55);

    vec2 qq = q * 22.0;
    float t = uTime;
    float w0 = vnoise(qq + vec2(t * 0.30, t * 0.18)) + 0.5 * vnoise(qq * 2.1 - vec2(t * 0.22, -t * 0.27));
    float wx = vnoise(qq + vec2(0.05, 0.0) + vec2(t * 0.30, t * 0.18)) + 0.5 * vnoise(qq * 2.1 + vec2(0.1, 0.0) - vec2(t * 0.22, -t * 0.27));
    float wy = vnoise(qq + vec2(0.0, 0.05) + vec2(t * 0.30, t * 0.18)) + 0.5 * vnoise(qq * 2.1 + vec2(0.0, 0.1) - vec2(t * 0.22, -t * 0.27));
    vec3 nW = normalize(vec3(-(wx - w0) * 0.22, -(wy - w0) * 0.22, 1.0));
    float diff = 0.55 + 0.45 * max(dot(nW, uSun), 0.0);
    float sh = mix(0.55, 1.0, shade);
    vec3 A = lin(w);
    col = A * (0.62 + 0.55 * diff) * sh;
    float fres = 0.04 + 0.96 * pow(1.0 - max(dot(nW, V), 0.0), 5.0);
    col = mix(col, lin(vec3(0.74, 0.88, 1.0)), fres * 0.5);
    float spec = pow(max(dot(reflect(-uSun, nW), V), 0.0), 90.0);
    col += vec3(1.0, 0.97, 0.9) * spec * 0.35 * shade;
    // 해안 포말
    float band = 1.0 - smoothstep(0.0, 0.17, depth);
    float waves = 0.5 + 0.5 * sin(depth * 58.0 - t * 1.5 + fbm(qq * 0.45) * 5.0);
    float pat = smoothstep(0.30, 0.72, fbm(qq * 1.2 + t * 0.08));
    float foam = band * (0.30 + 0.70 * waves * pat);
    foam = smoothstep(0.18, 0.78, foam) * 0.92;
    foam = max(foam, (1.0 - smoothstep(0.0, 0.025, depth)) * 0.85);
    col = mix(col, lin(vec3(0.96, 0.98, 1.0)) * (0.7 + 0.3 * shade), foam);
  }
  col = pow(col, vec3(1.0 / 2.2));
  gl_FragColor = vec4(col, uAlpha);
}`;
