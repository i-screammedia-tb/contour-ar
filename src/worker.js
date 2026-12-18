// 지형 분석을 화면과 따로 돌리는 웹 워커 (module worker).
import { createAnalyzer } from './terrain.js';

const analyzer = createAnalyzer();

self.onmessage = (e) => {
  const out = analyzer.handle(e.data);
  if (!out) return;
  const transfer = [];
  if (out.height) transfer.push(out.height.buffer);
  if (out.shade) transfer.push(out.shade.buffer);
  if (out.ink) transfer.push(out.ink.buffer);
  self.postMessage(out, transfer);
};
