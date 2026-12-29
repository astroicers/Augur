/**
 * 會動的部位（尾巴、噴水）的常數與純計算（規格 §11）。零圖片 import。
 * 格號、支點與 `src/img/sprite/sprite-manifest.json` 的 `parts` 同一組值（jest 釘住）。
 */
import type { Emotion } from './AvatarController';

export type MovingPart = 'tail' | 'spout';

/** 由下而上的疊放順序；索引就是 `parts.png` 的格號。`part` 有值的層會動。 */
export const PART_LAYERS: ReadonlyArray<{ name: string; part?: MovingPart }> = [
  { name: 'body-stroke' },
  { name: 'tail-stroke', part: 'tail' },
  { name: 'spout-stroke', part: 'spout' },
  { name: 'tail', part: 'tail' },
  { name: 'spout', part: 'spout' },
  { name: 'body' },
];

/** 轉動／縮放支點，格內比例 [x, y]。 */
export const PART_ORIGINS: Record<MovingPart, [number, number]> = {
  tail: [0.6640625, 0.84375],
  spout: [0.4453125, 0.181640625],
};

/** 一段動作：週期秒數與 [時間 %, 轉角 deg, 縮放] 關鍵格。 */
export interface Motion {
  seconds: number;
  frames: ReadonlyArray<readonly [number, number, number]>;
}

/** 各狀態的動作（專案主人看過示範後定案的數值）。 */
export const PART_MOTION: Record<Emotion, Record<MovingPart, Motion>> = {
  calm: {
    tail: { seconds: 5, frames: [[0, 0, 1], [50, -6, 1], [80, 2, 1], [100, 0, 1]] },
    spout: { seconds: 3, frames: [[0, 0, 1], [50, 0, 1.05], [100, 0, 1]] },
  },
  warning: {
    tail: { seconds: 2.2, frames: [[0, 0, 1], [50, -8, 1], [100, 0, 1]] },
    spout: { seconds: 1.2, frames: [[0, 0, 0.96], [50, 0, 1.16], [100, 0, 0.96]] },
  },
  critical: {
    tail: { seconds: 4, frames: [[0, -4, 1], [50, -6, 1], [100, -4, 1]] },
    spout: { seconds: 0.9, frames: [[0, 0, 1.14], [50, 0, 1.34], [100, 0, 1.14]] },
  },
  resolved: {
    tail: { seconds: 0.7, frames: [[0, 3, 1], [50, -11, 1], [100, 3, 1]] },
    spout: { seconds: 1.4, frames: [[0, 0, 1], [50, 0, 1.1], [100, 0, 1]] },
  },
};

/** 動作狀態：情緒優先；calm 時的 pending 與 warning 同一套動作。 */
export function motionState(emotion: Emotion, pending: boolean): Emotion {
  return emotion === 'calm' && pending ? 'warning' : emotion;
}
