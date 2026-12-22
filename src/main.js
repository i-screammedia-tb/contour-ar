// 앱 본체: 카메라/체험 모드 -> 종이 찾기 -> 자세 추정 -> 지형 분석(워커) -> 화면 합성, 그리고 화면 안내와 설정.
import {
  rectCorners, homography, poseFromCorners, focalFromCorners, aspectFromCorners, snapAspect, poseToMatrix,
} from './geometry.js';
import { detectPaper } from './paperDetect.js';
import { PaperTracker } from './tracker.js';
import { toGray, warpToPaper, gridSize } from './warp.js';
import { createAnalyzer } from './terrain.js';
import { TerrainView } from './renderer.js';
import { DemoPaper, orbitPose } from './demoScene.js';

const $ = (id) => document.getElementById(id);

/** 분석용 영상 가로 크기(픽셀). 세로는 카메라 비율에 맞춘다 */
const PROC_W = 640;
const params = new URLSearchParams(location.search);
const START_IN_DEMO = !!window.__DEMO_FIRST || params.has('demo');

// ---------- 설정 (localStorage에 저장) ----------
const settings = { paper: 'auto', exag: 1, debug: params.has('debug'), fAuto: true };
function loadSettings() {
  try { Object.assign(settings, JSON.parse(localStorage.getItem('contourAR') || '{}')); } catch {}
  if (params.has('debug')) settings.debug = true;
}
function saveSettings() {
  try { localStorage.setItem('contourAR', JSON.stringify({ paper: settings.paper, exag: settings.exag, debug: settings.debug })); } catch {}
}
loadSettings();

const PAPER_RATIOS = { A4: 1.4142, '8절': 1.4444, '레터': 1.2941 };

// ---------- 화면 요소 ----------
const stage = $('stage');
const video = $('cam');
const bgCanvas = $('bg');
const view3d = new TerrainView($('gl'));
const bgCtx = bgCanvas.getContext('2d');
const dbgCanvas = $('dbg');
const dbgCtx = dbgCanvas.getContext('2d');

/** 'starting' | 'camera' | 'demo' | 'blocked' */
let mode = 'starting';
let procH = 480;
const grabCanvas = document.createElement('canvas');
const grabCtx = grabCanvas.getContext('2d', { willReadFrequently: true });

// ---------- 분석 워커 ----------
let worker = null;
let localAnalyzer = createAnalyzer(); // 워커를 못 쓸 때 대신
let analyzing = false;

function startWorker() {
  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => onAnalysis(e.data);
    worker.onerror = () => {
      worker = null;
      localAnalyzer = createAnalyzer();
      analyzing = false;
    };
  } catch {
    worker = null;
    localAnalyzer = createAnalyzer();
  }
}

function postAnalyzer(msg, transfer) {
  if (worker) worker.postMessage(msg, transfer || []);
  else {
    const out = localAnalyzer.handle(msg);
    if (out) setTimeout(() => onAnalysis(out), 0);
  }
}

// ---------- 카메라 ----------
let stream = null;
let lastVideoTime = -1;

async function startCamera() {
  setStatus('카메라를 켜는 중…', 'info');
  $('perm-wait').hidden = false;
  hideCard();
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw Object.assign(new Error('no mediaDevices'), { name: 'NoMedia' });
    }
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 }, frameRate: { ideal: 30 } },
    });
    video.srcObject = stream;
    await video.play();
    try {
      const track = stream.getVideoTracks()[0];
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      if (caps.focusMode && caps.focusMode.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    } catch {}
    await new Promise((res) => { if (video.videoWidth) res(); else video.onloadedmetadata = res; });
    procH = Math.round(PROC_W * video.videoHeight / video.videoWidth) & -2;
    grabCanvas.width = PROC_W;
    grabCanvas.height = procH;
    mode = 'camera';
    video.hidden = false;
    bgCanvas.hidden = true;
    $('perm-wait').hidden = true;
    $('demo-tag').hidden = true;
    resetTracking();
    try { if (navigator.wakeLock) navigator.wakeLock.request('screen').catch(() => {}); } catch {}
  } catch (err) {
    $('perm-wait').hidden = true;
    mode = 'blocked';
    showCameraError(err);
  }
}

function showCameraError(err) {
  const name = err && err.name;
  let msg;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    msg = '카메라 사용이 허용되지 않았어요.\n주소창 옆 자물쇠(또는 카메라) 아이콘을 눌러 카메라를 "허용"으로 바꾼 뒤 다시 시도해 주세요.';
  } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    msg = '카메라를 찾지 못했어요.\n뒷면 카메라가 있는 태블릿에서 열어 주세요.';
  } else if (name === 'NoMedia') {
    msg = '이 화면에서는 카메라를 쓸 수 없어요.\n인터넷 주소가 https:// 로 시작하는지, 카카오톡 같은 앱 안이 아니라 크롬이나 삼성 인터넷에서 열었는지 확인해 주세요.';
  } else {
    msg = '카메라를 켜지 못했어요.\n다른 앱이 카메라를 쓰고 있지 않은지 확인하고 다시 시도해 주세요.';
  }
  showCard('카메라가 필요해요', msg);
}

function grabCameraFrame() {
  if (video.readyState < 2 || !video.videoWidth || video.currentTime === lastVideoTime) return null;
  lastVideoTime = video.currentTime;
  const h = Math.round(PROC_W * video.videoHeight / video.videoWidth) & -2;
  if (h !== procH) {
    procH = h;
    grabCanvas.height = procH;
    resetTracking();
  }
  grabCtx.drawImage(video, 0, 0, PROC_W, procH);
  return grabCtx.getImageData(0, 0, PROC_W, procH);
}

// ---------- 체험 모드 ----------
const demo = { scene: null, t0: 0, img: null };

function startDemo() {
  hideCard();
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  procH = 480;
  grabCanvas.width = PROC_W;
  grabCanvas.height = procH;
  bgCanvas.width = PROC_W;
  bgCanvas.height = procH;
  if (!demo.scene) demo.scene = new DemoPaper({ seed: 3, a: 1.4142, PH: 640 });
  demo.scene.shown = 0;
  demo.scene.build();
  demo.t0 = performance.now() / 1000 - parseFloat(params.get('t') || '0');
  demo.img = new ImageData(PROC_W, procH);
  mode = 'demo';
  video.hidden = true;
  bgCanvas.hidden = false;
  $('demo-tag').hidden = false;
  $('perm-wait').hidden = true;
  resetTracking();
}

/** 체험 모드 한 장면: 3.5초 빈 종이 -> 4.5초마다 등고선 한 줄씩 -> 9초 감상, 반복 */
function renderDemoFrame(now) {
  const sc = demo.scene;
  const t = now - demo.t0;
  const cycle = 3.5 + 5 * 4.5 + 9;
  const s = t % cycle;
  sc.setShown(s < 3.5 ? 0 : Math.min(5, 1 + Math.floor((s - 3.5) / 4.5)));
  let tilt = 16 + 17 * (0.5 + 0.5 * Math.sin(t * 0.33));
  if (params.has('tilt2') && t > 9) tilt = Math.min(parseFloat(params.get('tilt2')), 16 + (t - 9) * 12);
  const az = -90 + 38 * Math.sin(t * 0.21);
  const dist = 1.72 + 0.1 * Math.sin(t * 0.5);
  const roll = parseFloat(params.get('roll') || '0');
  const pose = orbitPose(sc.a, dist * (1 + 0.4 * Math.abs(Math.sin(roll * Math.PI / 180))), tilt, az, roll + 6 * Math.sin(t * 0.17));
  const f = 0.8 * PROC_W;
  sc.render(demo.img.data, PROC_W, procH, pose, { fx: f, fy: f, cx: PROC_W / 2, cy: procH / 2 }, t);
  bgCtx.putImageData(demo.img, 0, 0);
  return demo.img;
}

// ---------- 추적 상태 ----------
const tracker = new PaperTracker();
let fRatio = 0.78;          // 초점거리 / 영상 가로 (자동 보정됨)
const focalSamples = [];
const aspectSamples = [];
let aspectLocked = false;
let aspect = 1.4142;        // 종이 가로/세로
let tilt = 0;
let lastSeen = 0;
let lastAnalyzeAt = 0;
let requestId = 0;
let hasResult = false;
let modelView = null;
let prevCorners = null;
let cornerSpeed = 0;
const stats = { det: 0, ms: 0, an: 0, ink: 0, levels: 0 };
let lastToastAt = 0;
let terrainCount = 0;

function resetTracking() {
  tracker.reset();
  aspectSamples.length = 0;
  aspectLocked = false;
  hasResult = false;
  terrainCount = 0;
  modelView = null;
  prevCorners = null;
  view3d.clear();
  postAnalyzer({ type: 'reset' });
  try {
    const saved = localStorage.getItem('fr_' + PROC_W + 'x' + procH);
    if (saved && mode === 'camera') fRatio = Math.min(1.1, Math.max(0.6, parseFloat(saved)));
  } catch {}
}

const median = (arr) => {
  const s = arr.slice().sort((x, y) => x - y);
  return s[s.length >> 1];
};

function intrinsics() {
  const f = fRatio * PROC_W;
  return { fx: f, fy: f, cx: PROC_W / 2, cy: procH / 2 };
}

function lockAspect() {
  const m = median(aspectSamples);
  let r;
  if (settings.paper === 'auto') r = snapAspect(m);
  else {
    const p = PAPER_RATIOS[settings.paper] || 1.4142;
    r = m >= 1 ? p : 1 / p;
  }
  aspect = r;
  aspectLocked = true;
  postAnalyzer({ type: 'reset' });
}

let procCount = 0;
let lastImg = null; // 가장 최근에 분석한 원본 프레임
function processFrame(img, t) {
  procCount++;
  lastImg = img;
  const t0 = performance.now();
  const dd = settings.debug || seq ? {} : undefined;
  const det = detectPaper(img.data, PROC_W, procH, dd);
  if (dd) { stats.thr = dd.thr; stats.usedThr = dd.usedThr; stats.fail = dd.fail || ''; }
  if (seq) collectSeq(img, t, det, dd);
  const tr = tracker.update(det, t);
  stats.det = det ? 1 : 0;

  if (tr.state === 'tracking' && tr.corners) {
    lastSeen = t;
    const K = intrinsics();
    if (prevCorners) {
      let d = 0;
      for (let k = 0; k < 4; k++) d += Math.hypot(tr.corners[k][0] - prevCorners[k][0], tr.corners[k][1] - prevCorners[k][1]);
      cornerSpeed = d / 4;
    }
    prevCorners = tr.corners.map((p) => p.slice());
    tilt = poseFromCorners(tr.corners, aspectLocked ? aspect : 1.4142, K).tilt;

    if (det) {
      // 종이 비율: 거의 정면일 때 10번 모아서 고정
      if (!aspectLocked && tilt < 40) {
        aspectSamples.push(aspectFromCorners(tr.corners, K));
        if (aspectSamples.length >= 10) lockAspect();
      }
      // 초점거리: 비스듬히 볼 때 모아서 천천히 보정
      if (settings.fAuto && tilt > 22) {
        const f = focalFromCorners(tr.corners, K.cx, K.cy);
        if (isFinite(f) && f > 0.55 * PROC_W && f < 1.4 * PROC_W) {
          focalSamples.push(f);
          if (focalSamples.length > 90) focalSamples.shift();
          if (focalSamples.length >= 24) {
            const r = Math.min(1.05, Math.max(0.62, median(focalSamples) / PROC_W));
            if (Math.abs(r - fRatio) > 0.012) {
              fRatio = fRatio * 0.7 + r * 0.3;
              try { if (mode === 'camera') localStorage.setItem('fr_' + PROC_W + 'x' + procH, String(fRatio)); } catch {}
            }
          }
        }
      }
    }

    if (aspectLocked) {
      const pose = poseFromCorners(tr.corners, aspect, intrinsics());
      modelView = poseToMatrix(pose);
      tilt = pose.tilt;
      maybeAnalyze(img, tr.corners, t);
    }
  } else if (tr.state !== 'tracking' && t - lastSeen > 2.2 && aspectLocked) {
    // 종이를 한동안 놓치면 처음부터
    aspectLocked = false;
    aspectSamples.length = 0;
    hasResult = false;
    modelView = null;
    view3d.clear();
    postAnalyzer({ type: 'reset' });
  }
  stats.ms = performance.now() - t0;
}

/** 너무 기울었거나 흔들릴 때는 건너뛰고, 0.26초에 한 번만 분석 요청 */
function maybeAnalyze(img, corners, t) {
  if (analyzing || t - lastAnalyzeAt < 0.26 || tilt > 40 || cornerSpeed > 6) return;
  lastAnalyzeAt = t;
  const H = homography(rectCorners(aspect), corners);
  const [gw, gh] = gridSize(aspect);
  const gray = warpToPaper(toGray(img.data, PROC_W, procH), PROC_W, procH, H, aspect, gw, gh);
  analyzing = true;
  postAnalyzer(
    { type: 'analyze', id: ++requestId, gray, gw, gh, a: aspect, exag: settings.exag, force: false, wantInk: settings.debug },
    [gray.buffer],
  );
}

function onAnalysis(msg) {
  if (msg.type === 'shade') {
    view3d.setShade(msg.shade, msg.gw, msg.gh);
    view3d.setZScale(msg.zScale);
    return;
  }
  if (msg.type !== 'result') return;
  analyzing = false;
  stats.an = msg.ms || 0;
  stats.st = msg.status;
  stats.cnt = stats.cnt || {};
  stats.cnt[msg.status] = (stats.cnt[msg.status] || 0) + 1;
  if (msg.status !== 'terrain') return;
  stats.ink = msg.inkCount;
  stats.levels = msg.levels;
  view3d.setTerrain(msg.height, msg.shade, msg.gw, msg.gh, msg.a, msg.levels);
  view3d.setZScale(msg.zScale);
  terrainCount++;
  hasResult = true;
  if (msg.noLand && performance.now() - lastToastAt > 20000) {
    lastToastAt = performance.now();
    toast('선이 끝까지 이어져 있는지 확인해 보세요. 섬은 종이 안에서 닫혀야 해요.');
  }
  if (settings.debug && msg.ink) drawInkThumb(msg.ink, msg.gw, msg.gh);
}

// ---------- 안내 문구 ----------
const statusEl = $('status');
let statusText = '';
function setStatus(text, cls) {
  if (text === statusText) return;
  statusText = text;
  statusEl.textContent = text;
  statusEl.className = 'pill ' + (cls || '');
  statusEl.hidden = !text;
}

let toastTimer = 0;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5200);
}

function showCard(title, body) {
  $('card-title').textContent = title;
  $('card-body').textContent = body;
  $('card').hidden = false;
}
function hideCard() {
  $('card').hidden = true;
}

function updateUI(t) {
  if (mode === 'blocked' || mode === 'starting') {
    $('guide').hidden = true;
    return;
  }
  const tracking = tracker.state === 'tracking';
  const showing = view3d.hasTerrain && modelView && tracking;
  $('guide').hidden = tracking;
  $('legend').hidden = !showing;
  if (tracking) {
    if (aspectLocked) {
      if (hasResult) setStatus('', '');
      else setStatus(tilt > 40 ? '조금 더 위에서 비춰 주세요' : '등고선을 읽는 중…', 'info');
    } else setStatus('종이를 읽는 중…', 'info');
  } else {
    setStatus(
      t - lastSeen < 2.2 && lastSeen ? '종이가 잘 안 보여요. 종이 전체가 화면에 들어오게 해 주세요' : '흰 종이를 화면에 보여 주세요',
      'info',
    );
  }
  if (settings.debug) {
    const lines = [
      `mode ${mode}  fps ${fps.toFixed(0)}  frame ${stats.ms.toFixed(1)}ms`,
      `track ${tracker.state}  tilt ${tilt.toFixed(0)}°  a ${aspect.toFixed(3)}${aspectLocked ? '' : '?'}  f ${fRatio.toFixed(3)}w`,
      `paper thr ${stats.thr ?? '-'}→${stats.usedThr ?? '-'}  ${stats.fail ? 'fail ' + stats.fail : 'ok'}`,
      `analysis ${stats.an.toFixed(0)}ms  ink ${stats.ink}  levels ${stats.levels}  n ${terrainCount}  ${JSON.stringify(stats.cnt || {})}  speed ${cornerSpeed.toFixed(1)}`,
    ];
    $('debug').textContent = lines.join('\n');
    $('debug').hidden = false;
  } else {
    $('debug').hidden = true;
  }
}

/** 선생님용: 인식한 펜 선 미리보기 */
function drawInkThumb(ink, w, h) {
  const c = $('thumb');
  c.hidden = false;
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  const im = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = ink[(h - 1 - y) * w + x] ? 20 : 235;
    const o = (y * w + x) * 4;
    im.data[o] = v; im.data[o + 1] = v; im.data[o + 2] = v; im.data[o + 3] = 255;
  }
  ctx.putImageData(im, 0, 0);
}

function drawDebugOverlay(s, ox, oy, W, H) {
  if (dbgCanvas.width !== W || dbgCanvas.height !== H) {
    dbgCanvas.width = W;
    dbgCanvas.height = H;
  }
  dbgCtx.clearRect(0, 0, W, H);
  dbgCanvas._on = true;
  if (!tracker.corners) return;
  dbgCtx.strokeStyle = '#00ff88';
  dbgCtx.lineWidth = 3;
  dbgCtx.beginPath();
  tracker.corners.forEach((p, k) => {
    const x = s * p[0] + ox, y = s * p[1] + oy;
    if (k) dbgCtx.lineTo(x, y); else dbgCtx.moveTo(x, y);
  });
  dbgCtx.closePath();
  dbgCtx.stroke();
  dbgCtx.fillStyle = '#ff0';
  tracker.corners.forEach((p) => dbgCtx.fillRect(s * p[0] + ox - 4, s * p[1] + oy - 4, 8, 8));
}

// ---------- 매 프레임 ----------
let lastFrame = performance.now();
let fps = 30;
let dprScale = 1;  // 느린 기기에서 해상도 낮추기
let slowFrames = 0;

function loop(now) {
  requestAnimationFrame(loop);
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  fps = fps * 0.95 + (1 / Math.max(dt, 0.001)) * 0.05;
  const t = now / 1000;
  const W = stage.clientWidth, H = stage.clientHeight;

  if (mode === 'camera' || mode === 'demo') {
    const img = mode === 'demo' ? renderDemoFrame(t) : grabCameraFrame();
    if (img) processFrame(img, t);
  }

  // 영상은 object-fit: cover 로 화면을 채운다. 같은 변환을 3D 카메라에도 적용
  const s = Math.max(W / PROC_W, H / procH);
  const ox = (W - s * PROC_W) / 2, oy = (H - s * procH) / 2;
  const f = fRatio * PROC_W;
  if (fps < 22) slowFrames++;
  else slowFrames = Math.max(0, slowFrames - 1);
  if (slowFrames > 90 && dprScale > 0.7) {
    dprScale = Math.max(0.7, dprScale * 0.85);
    slowFrames = 0;
  }
  const viewParams = {
    fx: s * f, fy: s * f,
    cx: s * (PROC_W / 2) + ox, cy: s * (procH / 2) + oy,
    W, H,
    dpr: Math.max(0.7, Math.min(window.devicePixelRatio || 1, 1.5) * dprScale),
  };
  const tracking = tracker.state === 'tracking';
  const alpha = view3d.hasTerrain && modelView && tracking && aspectLocked ? (params.has('ghost') ? 0.5 : 1) : 0;
  view3d.render(dt, modelView, viewParams, alpha);
  updateUI(t);
  if (settings.debug) drawDebugOverlay(s, ox, oy, W, H);
  else if (dbgCanvas._on) {
    dbgCtx.clearRect(0, 0, dbgCanvas.width, dbgCanvas.height);
    dbgCanvas._on = false;
  }
}

// ---------- 설정 패널 ----------
function paintLegend() {
  const colors = ['#cdb888', '#86913f', '#4d7330', '#2b5023', '#5c6344', '#9e9a8f'];
  $('legend-bar').style.background = `linear-gradient(to top, ${colors.join(',')})`;
}

function bindUI() {
  paintLegend();
  $('gear').onclick = () => { $('panel').hidden = !$('panel').hidden; };
  $('panel-close').onclick = () => { $('panel').hidden = true; };
  $('full').onclick = () => {
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen();
    } catch {}
  };
  document.querySelectorAll('#paper-seg button').forEach((b) => {
    b.onclick = () => {
      settings.paper = b.dataset.v;
      saveSettings();
      syncUI();
      aspectLocked = false;
      aspectSamples.length = 0;
      hasResult = false;
      view3d.clear();
      postAnalyzer({ type: 'reset' });
    };
  });
  $('exag').oninput = () => {
    settings.exag = parseFloat($('exag').value);
    $('exag-v').textContent = '×' + settings.exag.toFixed(1);
    saveSettings();
  };
  $('exag').onchange = () => postAnalyzer({ type: 'reshade', exag: settings.exag });
  $('dbg-t').onchange = () => {
    settings.debug = $('dbg-t').checked;
    saveSettings();
    $('thumb').hidden = !settings.debug;
  };
  $('recal').onclick = () => {
    focalSamples.length = 0;
    fRatio = 0.78;
    try { localStorage.removeItem('fr_' + PROC_W + 'x' + procH); } catch {}
    resetTracking();
    $('panel').hidden = true;
  };
  $('mode-btn').onclick = () => {
    $('panel').hidden = true;
    if (mode === 'demo') startCamera();
    else startDemo();
  };
  $('snap').onclick = saveSnapshot;
  $('seq').onclick = () => { $('panel').hidden = true; startSeq(); };
  $('retry').onclick = () => startCamera();
  $('to-demo').onclick = () => startDemo();
  syncUI();
}

/** 앱이 실제로 분석한 원본 프레임(안내 글자·화살표 없음)을 PNG로 저장. 파일 이름에 인식 결과가 들어간다 */
function saveSnapshot() {
  if (!lastImg) { toast('아직 저장할 화면이 없어요. 카메라가 켜진 뒤에 눌러 주세요.'); return; }
  const c = document.createElement('canvas');
  c.width = lastImg.width;
  c.height = lastImg.height;
  c.getContext('2d').putImageData(lastImg, 0, 0);
  const dd = {};
  const det = detectPaper(lastImg.data, lastImg.width, lastImg.height, dd);
  const name = `diag_${mode}_thr${dd.thr ?? 'x'}-${dd.usedThr ?? 'x'}_${det ? 'ok' : 'fail-' + (dd.fail || '?')}_f${fRatio.toFixed(2)}_tilt${tilt.toFixed(0)}.png`;
  c.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('사진을 저장했어요: ' + name);
  }, 'image/png');
}

/** 3초 동안 0.25초마다 한 장씩(12장) 모아 4x3 격자 PNG 한 장으로 저장. 칸마다 원본 픽셀 그대로(무손실) */
let seq = null;
const SEQ_N = 12, SEQ_COLS = 4;
function startSeq() {
  if (!lastImg) { toast('아직 촬영할 화면이 없어요. 카메라가 켜진 뒤에 눌러 주세요.'); return; }
  seq = { frames: [], marks: [], last: -1 };
  toast('3초 동안 촬영해요. 종이를 평소처럼 비춰 주세요.');
}
function collectSeq(img, t, det, dd) {
  if (t - seq.last < 0.25) return;
  seq.last = t;
  seq.frames.push(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height));
  seq.marks.push(det ? 'ok' : (dd && dd.fail) || 'x');
  if (seq.frames.length >= SEQ_N) finishSeq();
}
function finishSeq() {
  const { frames, marks } = seq;
  seq = null;
  const w = frames[0].width, h = frames[0].height, rows = Math.ceil(frames.length / SEQ_COLS);
  const c = document.createElement('canvas');
  c.width = w * SEQ_COLS;
  c.height = h * rows;
  const g = c.getContext('2d');
  frames.forEach((f, i) => g.putImageData(f, (i % SEQ_COLS) * w, ((i / SEQ_COLS) | 0) * h));
  const name = `seq_${mode}_${w}x${h}_f${fRatio.toFixed(2)}_${marks.join('-')}.png`;
  c.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('연속 촬영을 저장했어요: ' + name);
  }, 'image/png');
}

function syncUI() {
  document.querySelectorAll('#paper-seg button').forEach((b) => b.classList.toggle('on', b.dataset.v === settings.paper));
  $('exag').value = settings.exag;
  $('exag-v').textContent = '×' + settings.exag.toFixed(1);
  $('dbg-t').checked = settings.debug;
  $('mode-btn').textContent = mode === 'demo' ? '카메라로 돌아가기' : '체험 모드로 보기 (카메라 없이)';
}
setInterval(syncUI, 800);

// ---------- 시작 ----------
startWorker();
bindUI();
requestAnimationFrame(loop);
if (START_IN_DEMO) startDemo();
else startCamera();

// 콘솔에서 상태를 들여다보는 디버그용 핸들
window.__contour = {
  seek(sec) { demo.t0 = performance.now() / 1000 - sec; },
  settings,
  view: view3d,
  tracker,
  get state() {
    return { procCount, aspectSamples: aspectSamples.length, mode, aspectLocked, aspect, fRatio, tilt, stats, hasTerrain: view3d.hasTerrain };
  },
};
