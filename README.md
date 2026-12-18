# 등고선 AR

흰 종이에 굵은 펜으로 그린 등고선을 태블릿 카메라로 비추면, 그 자리에 바다 위의 섬과 산이 입체 지형으로 나타나는 학습 프로그램.

## 실행

빌드 과정이 없다. ES 모듈이라 `file://`로는 열리지 않으니 폴더를 웹 서버로 띄운다.

```powershell
python -m http.server 8000 --bind 127.0.0.1
```

그다음 브라우저에서 `http://localhost:8000` 을 연다.

- `?demo`: 체험 모드(카메라 없이 가상 종이)로 시작
- `?debug`: 인식 정보와 꼭짓점 표시
- `index.html` 의 `window.__DEMO_FIRST`: `true`면 체험 모드, `false`면 카메라로 시작 (지금은 `false`)
- three.js는 `index.html` 의 importmap으로 CDN에서 불러온다. 인터넷 없이 쓰려면 `three.module.js`·`three.core.js`를 `vendor/` 에 두고 importmap 경로를 바꾼다.
- 태블릿 카메라는 https(또는 localhost)에서만 켜진다. 다른 기기에서 쓰려면 https로 배포해야 한다.

## 파일 구조

| 파일 | 하는 일 |
|---|---|
| `src/main.js` | 앱 본체: 모드 전환, 매 프레임 처리, 안내 문구, 설정 패널 |
| `src/paperDetect.js` | 카메라 영상에서 흰 종이의 네 꼭짓점 찾기 |
| `src/tracker.js` | 꼭짓점 추적과 떨림 줄이기 (One Euro 필터) |
| `src/geometry.js` | 호모그래피, 카메라 자세, 초점거리·종이 비율 추정 |
| `src/warp.js` | 종이 부분을 반듯한 격자로 펴기 |
| `src/terrain.js` | 펜 선 추출, 끊긴 선 잇기, 높이 계산, 그림자 (DOM 없음) |
| `src/worker.js` | terrain.js를 웹 워커에서 돌리기 |
| `src/renderer.js` | three.js로 지형 그리기 |
| `src/shaders.js` | 지형·바다 색칠 셰이더 |
| `src/demoScene.js` | 체험 모드용 가상 종이 영상 합성 |
| `css/style.css` | 화면 스타일 |

## 처리 흐름

카메라(또는 체험 모드) 영상 640px → `detectPaper` → `PaperTracker` → 종이 비율·초점거리 고정 → 자세(모델뷰 행렬)
→ 0.26초마다 종이를 펴서 워커로 → `extractInk` → `bridgeGaps` → `buildHeight` → `shadowMap`
→ `TerrainView.setTerrain` 이 이전 지형에서 새 지형으로 부드럽게 바꿔 그린다.
