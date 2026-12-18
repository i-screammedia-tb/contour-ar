// three.js로 종이 위에 지형을 그린다. 카메라는 실제 카메라의 내부값(fx, fy, cx, cy)을 그대로 쓴다.
import {
  WebGLRenderer, Scene, PerspectiveCamera, Group, Mesh, PlaneGeometry, BoxGeometry,
  ShaderMaterial, MeshBasicMaterial, DataTexture, Color, Vector2, Vector3, DataUtils,
  RGBAFormat, HalfFloatType, LinearFilter, ClampToEdgeWrapping, LinearSRGBColorSpace,
} from 'three';
import { terrainVertex, terrainFragment } from './shaders.js';
import { SEA_LEVEL, SUN_DIR } from './terrain.js';

const toHalf = (v) => DataUtils.toHalfFloat(v);
const NEAR = 0.05, FAR = 30;

export class TerrainView {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    this.renderer.setClearColor(0, 0);
    this.renderer.outputColorSpace = LinearSRGBColorSpace; // 셰이더가 직접 감마 보정한다
    this.scene = new Scene();
    this.camera = new PerspectiveCamera(50, 1, NEAR, FAR);
    this.camera.matrixAutoUpdate = false;
    this.group = new Group(); // 종이 좌표계
    this.group.matrixAutoUpdate = false;
    this.scene.add(this.group);
    this.gw = 0;
    this.gh = 0;
    this.a = 1;
    this.srcH = this.srcS = this.targetH = this.targetS = null;
    this.mix = 1;
    this.mixSpeed = 1.6; // 새 지형으로 바뀌는 속도 (1/초)
    this.zScale = 0.07;
    this.tint = 2.4;
    this.alpha = 0;
    this.time = 0;
    this.mesh = null;
    this.slab = null; // 종이 아래 깔리는 바다 판
    this.hasTerrain = false;
  }

  _makeTex(data, w, h) {
    const t = new DataTexture(data, w, h, RGBAFormat, HalfFloatType);
    t.minFilter = LinearFilter;
    t.magFilter = LinearFilter;
    t.wrapS = t.wrapT = ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.flipY = false;
    t.needsUpdate = true;
    return t;
  }

  /** R=높이(1/16 단위로 자른 값), G=그림자, B=높이 나머지, A=1 */
  _pack(height, shade, w, h) {
    const n = w * h, out = new Uint16Array(n * 4);
    for (let i = 0; i < n; i++) {
      const hi = Math.floor(height[i] * 16) / 16;
      out[i * 4] = toHalf(hi);
      out[i * 4 + 1] = toHalf(shade[i]);
      out[i * 4 + 2] = toHalf(height[i] - hi);
      out[i * 4 + 3] = toHalf(1);
    }
    return out;
  }

  _init(gw, gh, a) {
    this.gw = gw;
    this.gh = gh;
    this.a = a;
    const flatH = new Float32Array(gw * gh).fill(-0.8);
    const flatS = new Float32Array(gw * gh).fill(1);
    this.srcH = flatH;
    this.srcS = flatS;
    this.targetH = flatH;
    this.targetS = flatS;
    this.mix = 1;
    this.texA = this._makeTex(this._pack(flatH, flatS, gw, gh), gw, gh);
    this.texB = this._makeTex(this._pack(flatH, flatS, gw, gh), gw, gh);
    for (const m of [this.mesh, this.slab]) {
      if (!m) continue;
      this.group.remove(m);
      m.geometry.dispose();
      m.material.dispose();
    }

    const geo = new PlaneGeometry(a, 1, Math.min(gw - 1, Math.round(gw / 2)), Math.min(gh - 1, Math.round(gh / 2)));
    geo.translate(a / 2, 0.5, 0);
    this.uniforms = {
      uTexA: { value: this.texA },
      uTexB: { value: this.texB },
      uMix: { value: 1 },
      uScale: { value: this.zScale },
      uTime: { value: 0 },
      uAlpha: { value: 0 },
      uTint: { value: this.tint },
      uTexel: { value: new Vector2(1 / gw, 1 / gh) },
      uWorld: { value: new Vector2(a, 1) },
      uSun: { value: new Vector3(...SUN_DIR) },
      uCam: { value: new Vector3(0, 0, 3) },
    };
    const mat = new ShaderMaterial({ vertexShader: terrainVertex, fragmentShader: terrainFragment, uniforms: this.uniforms, transparent: true });
    this.mesh = new Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.group.add(this.mesh);

    const slabGeo = new BoxGeometry(a, 1, 0.06);
    const slabMat = new MeshBasicMaterial({ transparent: true });
    slabMat.color = new Color().setRGB(0.2, 0.52, 0.74, LinearSRGBColorSpace);
    this.slab = new Mesh(slabGeo, slabMat);
    this.slab.frustumCulled = false;
    this.group.add(this.slab);
    this._placeSlab();
  }

  _placeSlab() {
    if (this.slab) this.slab.position.set(this.a / 2, 0.5, SEA_LEVEL * this.zScale - 0.0035 - 0.03);
  }

  setZScale(z) {
    this.zScale = z;
    if (this.uniforms) this.uniforms.uScale.value = z;
    this._placeSlab();
  }

  /** 부드러운 전환 곡선 */
  _ease() {
    return this.mix < 1 ? this.mix * this.mix * (3 - 2 * this.mix) : 1;
  }

  setTerrain(height, shade, gw, gh, a, levels) {
    if (gw !== this.gw || gh !== this.gh || Math.abs(a - this.a) > 1e-4 || !this.mesh) this._init(gw, gh, a);
    // 지금 화면에 보이는 (전환 중인) 모습을 새 출발점으로
    const e = this._ease(), n = gw * gh;
    const curH = new Float32Array(n), curS = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      curH[i] = this.srcH[i] * (1 - e) + this.targetH[i] * e;
      curS[i] = this.srcS[i] * (1 - e) + this.targetS[i] * e;
    }
    this.srcH = curH;
    this.srcS = curS;
    this.targetH = height;
    this.targetS = shade;
    this.texA.image.data.set(this._pack(this.srcH, this.srcS, gw, gh));
    this.texA.needsUpdate = true;
    this.texB.image.data.set(this._pack(this.targetH, this.targetS, gw, gh));
    this.texB.needsUpdate = true;
    this.mix = 0;
    this.uniforms.uMix.value = 0;
    this.tint = Math.max(2.4, levels - 0.1);
    this.uniforms.uTint.value = this.tint;
    this.hasTerrain = true;
  }

  setShade(shade, gw, gh) {
    if (!this.hasTerrain || gw !== this.gw || gh !== this.gh) return;
    this.targetS = shade;
    this.texB.image.data.set(this._pack(this.targetH, shade, gw, gh));
    this.texB.needsUpdate = true;
    if (this.mix >= 1) {
      this.srcS = shade;
      this.texA.image.data.set(this.texB.image.data);
      this.texA.needsUpdate = true;
    }
  }

  clear() {
    this.hasTerrain = false;
  }

  /**
   * @param dt 지난 프레임부터 걸린 시간(초)
   * @param modelView 종이 -> 카메라 행렬(열 우선 16원소) 또는 null
   * @param view {fx, fy, cx, cy, W, H, dpr} 화면 픽셀 기준 카메라 내부값
   * @param targetAlpha 보일 정도(0..1)
   */
  render(dt, modelView, view, targetAlpha) {
    const r = this.renderer, W = view.W, H = view.H;
    if (this.canvas._w !== W || this.canvas._h !== H || this.canvas._dpr !== view.dpr) {
      r.setPixelRatio(view.dpr);
      r.setSize(W, H, false);
      this.canvas._w = W;
      this.canvas._h = H;
      this.canvas._dpr = view.dpr;
    }
    const cam = this.camera, P = cam.projectionMatrix;
    P.set(
      2 * view.fx / W, 0, 1 - 2 * view.cx / W, 0,
      0, 2 * view.fy / H, 2 * view.cy / H - 1, 0,
      0, 0, -(FAR + NEAR) / (FAR - NEAR), -2 * FAR * NEAR / (FAR - NEAR),
      0, 0, -1, 0,
    );
    cam.projectionMatrixInverse.copy(P).invert();
    this.time += dt;
    if (this.mesh) {
      this.mix = Math.min(1, this.mix + dt * this.mixSpeed);
      this.uniforms.uMix.value = this._ease();
      this.alpha += (targetAlpha - this.alpha) * Math.min(1, dt * 7);
      if (Math.abs(targetAlpha - this.alpha) < 0.004) this.alpha = targetAlpha;
      this.uniforms.uAlpha.value = this.alpha;
      this.slab.material.opacity = this.alpha;
      this.uniforms.uTime.value = this.time;
    }
    if (modelView) {
      this.group.matrix.fromArray(modelView);
      this.group.matrixWorldNeedsUpdate = true;
      const inv = this.group.matrix.clone().invert();
      if (this.uniforms) this.uniforms.uCam.value.set(0, 0, 0).applyMatrix4(inv);
    }
    const visible = !!(this.mesh && this.alpha > 0.003 && modelView);
    if (this.mesh) {
      this.mesh.visible = visible;
      this.slab.visible = visible;
    }
    r.render(this.scene, cam);
  }
}
