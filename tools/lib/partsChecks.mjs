/**
 * §11 會動的部位（`parts.png`）的機械驗收。由 `check-sprite-sheets.mjs` 呼叫。
 *
 * finding 刻意不帶 `cell`：`report()` 的逐格表與 diff 圖只認 directions / reactions 兩張的格號，
 * 部位圖的格號寫在訊息裡。
 */
import { CELL_COUNT, cellBufferOf, compositeOver, gazeEnabled, windowRect } from './spriteChecks.mjs';

/** 由下而上的疊放順序 = 格號。與 `src/avatar/spriteParts.ts` 的 `PART_LAYERS` 同序（jest 釘住）。 */
export const PART_CELLS = ['body-stroke', 'tail-stroke', 'spout-stroke', 'tail', 'spout', 'body'];
export const MOVING_PARTS = ['tail', 'spout'];

const error = (id, message) => ({ id, severity: 'error', sheet: 'parts', message });

const inside = (x, y, r) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1;
const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

export function checkParts(parts, directions, manifest) {
  const { sheet: geom } = manifest;
  const { cellPx } = geom;
  if (parts.width !== geom.width || parts.height !== geom.height) {
    return [
      error(
        'SP-11.1/尺寸',
        `parts 是 ${parts.width}×${parts.height}，必須與兩張 sheet 同為 ${geom.width}×${geom.height}`
      ),
    ];
  }
  const out = [];
  if (gazeEnabled(manifest)) {
    out.push(error('SP-11.5/視線', '部位圖只有一套身體、不跟視線格換；有 parts 時 features.gaze 必須是 false'));
  }

  const cells = Array.from({ length: CELL_COUNT }, (_, c) => cellBufferOf(parts, c, manifest));
  const band = Math.round(manifest.margins.opaqueFree * cellPx);
  cells.forEach((buf, c) => {
    let painted = 0;
    let inBand = 0;
    for (let y = 0; y < cellPx; y++) {
      for (let x = 0; x < cellPx; x++) {
        if (buf[(y * cellPx + x) * 4 + 3] === 0) {
          continue;
        }
        painted++;
        if (x < band || y < band || x >= cellPx - band || y >= cellPx - band) {
          inBand++;
        }
      }
    }
    const name = PART_CELLS[c];
    if (name && painted === 0) {
      out.push(error('SP-11.1/格內容', `格${c}（${name}）是空的`));
    }
    if (!name && painted > 0) {
      out.push(error('SP-11.1/格內容', `格${c} 必須全透明，實際有 ${painted} 個像素`));
    }
    if (inBand > 0) {
      out.push(error('SP-11.2/透明帶', `格${c} 外緣 ${band}px 內有 ${inBand} 個不透明像素`));
    }
  });

  const zones = manifest.parts.zones.map((z) => windowRect(z, cellPx));
  for (const [key, win] of Object.entries(manifest.windows)) {
    const face = windowRect(win, cellPx);
    manifest.parts.zones.forEach((_, i) => {
      if (overlaps(zones[i], face)) {
        out.push(error('SP-11.4/動作區蓋到臉', `parts.zones[${i}] 與臉部視窗 ${key} 重疊`));
      }
    });
  }

  // 靜止時部位圖疊起來必須就是原圖：動作區以外逐像素相同（預乘 alpha 比對），臉因此不可能位移。
  const rest = cells.slice(0, PART_CELLS.length).reduce(compositeOver);
  const still = cellBufferOf(directions, 4, manifest);
  const { tolerance } = manifest.parts;
  let differ = 0;
  let first = '';
  for (let y = 0; y < cellPx; y++) {
    for (let x = 0; x < cellPx; x++) {
      if (zones.some((z) => inside(x, y, z))) {
        continue;
      }
      const o = (y * cellPx + x) * 4;
      const [a, b] = [rest[o + 3], still[o + 3]];
      let d = Math.abs(a - b);
      for (let k = 0; k < 3; k++) {
        d = Math.max(d, Math.abs(rest[o + k] * a - still[o + k] * b) / 255);
      }
      if (d > tolerance) {
        differ++;
        first ||= `(${x}, ${y})`;
      }
    }
  }
  if (differ > 0) {
    out.push(
      error(
        'SP-11.3/靜止合成',
        `動作區以外有 ${differ} 個像素與 directions 中性格不同（第一個在 ${first}，容差 ${tolerance}）`
      )
    );
  }
  return out;
}
