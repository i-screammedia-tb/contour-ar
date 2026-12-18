// 프레임마다 찾은 종이 꼭짓점을 안정적으로 이어 붙인다.
// searching(찾는 중) -> 비슷한 위치가 3번 연속 -> tracking(추적 중) -> 15프레임 이상 놓치면 lost
import { OneEuroFilter } from './geometry.js';

export class PaperTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.state = 'searching';
    this.filters = null;
    this.corners = null;
    this.cand = null;
    this.candN = 0;
    this.lost = 0;
    this.outliers = 0;
  }

  /** ref와 가장 가깝게 꼭짓점 순서를 돌려 맞춘다 */
  _reorder(pts, ref) {
    let best = 0, bestD = Infinity;
    for (let r = 0; r < 4; r++) {
      let d = 0;
      for (let k = 0; k < 4; k++) {
        const p = pts[(k + r) % 4], q = ref[k];
        d += (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2;
      }
      if (d < bestD) { bestD = d; best = r; }
    }
    return [0, 1, 2, 3].map((k) => pts[(k + best) % 4]);
  }

  _mkFilters() {
    this.filters = Array.from({ length: 8 }, () => new OneEuroFilter(1.6, 0.05, 1));
  }

  _apply(pts, t) {
    this.corners = pts.map((p, k) => [this.filters[k * 2].filter(p[0], t), this.filters[k * 2 + 1].filter(p[1], t)]);
  }

  /**
   * @param det detectPaper 결과 또는 null
   * @param t 초 단위 시각
   */
  update(det, t) {
    if (!det) {
      this.lost++;
      this.cand = null;
      this.candN = 0;
      if (this.state === 'tracking' && this.lost > 14) this.state = 'lost';
      return { state: this.state, corners: this.state === 'tracking' ? this.corners : null, lost: this.lost };
    }
    this.lost = 0;

    if (this.state === 'tracking') {
      const pts = this._reorder(det.corners, this.corners);
      let d = 0;
      for (let k = 0; k < 4; k++) d += Math.hypot(pts[k][0] - this.corners[k][0], pts[k][1] - this.corners[k][1]);
      d /= 4;
      const diag = Math.hypot(this.corners[2][0] - this.corners[0][0], this.corners[2][1] - this.corners[0][1]);
      if (d > Math.max(30, diag * 0.16)) {
        // 갑자기 튀면 몇 번은 무시, 계속되면 종이가 정말 움직인 것으로 보고 필터를 새로 시작
        this.outliers++;
        if (this.outliers < 6) return { state: 'tracking', corners: this.corners, lost: 0 };
        this._mkFilters();
        this.outliers = 0;
      } else {
        this.outliers = 0;
      }
      this._apply(pts, t);
      return { state: 'tracking', corners: this.corners, lost: 0 };
    }

    let pts = det.corners;
    if (this.cand) {
      pts = this._reorder(pts, this.cand);
      let d = 0;
      for (let k = 0; k < 4; k++) d += Math.hypot(pts[k][0] - this.cand[k][0], pts[k][1] - this.cand[k][1]);
      this.candN = d / 4 < 12 ? this.candN + 1 : 1;
    } else {
      this.candN = 1;
    }
    this.cand = pts;
    if (this.candN >= 3) {
      this.state = 'tracking';
      this._mkFilters();
      this._apply(pts, t);
      return { state: 'tracking', corners: this.corners, lost: 0, fresh: true };
    }
    return { state: 'searching', corners: null, lost: 0 };
  }
}
