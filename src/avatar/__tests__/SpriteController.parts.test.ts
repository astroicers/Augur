/**
 * 會動的部位（尾巴、噴水；規格 §11）。`SpriteController` 只有在給了 `partsUrl` 時才掛部位圖層，
 * 既有的四層契約由 `SpriteController.test.ts` 釘住（那邊不給 `partsUrl`）。
 */
import * as fs from 'fs';
import * as path from 'path';

import { SpriteController, type LoadedSheet, type SpriteControllerOptions, type SpriteStatus } from '../SpriteController';
import { PART_LAYERS, PART_ORIGINS } from '../spriteParts';

const SHEET: LoadedSheet = { width: 1536, height: 1536 };
const PARTS = ['body-stroke', 'tail-stroke', 'spout-stroke', 'tail', 'spout', 'body'];
const ALL = ['base', ...PARTS, 'expr', 'mouth', 'blink'];
const POS = ['0% 0%', '50% 0%', '100% 0%', '0% 50%', '50% 50%', '100% 50%'];

async function flush() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

async function rig(over: Partial<SpriteControllerOptions> = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const statuses: SpriteStatus[] = [];
  const asked: string[] = [];
  const load = over.loadSheet ?? (() => Promise.resolve(SHEET));
  const c = new SpriteController({
    partsUrl: 'parts.png',
    random: () => 0.5,
    matchMedia: () => ({ matches: false }),
    onStatus: (s) => statuses.push(s),
    ...over,
    loadSheet: (u) => {
      asked.push(u);
      return load(u);
    },
  });
  c.mount(host);
  await flush();
  const layer = (n: string) => host.querySelector<HTMLElement>(`[data-layer="${n}"]`);
  return {
    c,
    host,
    statuses,
    asked,
    layer,
    stage: () => host.querySelector<HTMLElement>('[role="img"]')!,
    shown: (n: string) => !!layer(n) && layer(n)!.style.display !== 'none',
  };
}

/** 角色是「原本的靜止圖」：base 顯示、沒有任何部位層顯示。 */
function expectStill(r: Awaited<ReturnType<typeof rig>>) {
  expect(r.shown('base')).toBe(true);
  expect(PARTS.filter((n) => r.shown(n))).toEqual([]);
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  document.body.innerHTML = '';
});

test('部位圖到位：z 序在 base 與臉之間、取部位圖的固定格、base 讓位、臉的圖層不受影響', async () => {
  const r = await rig();
  expect(Array.from(r.stage().children).map((e) => (e as HTMLElement).dataset.layer)).toEqual(ALL);
  expect(r.shown('base')).toBe(false);
  PARTS.forEach((n, cell) => {
    const el = r.layer(n)!;
    expect(r.shown(n)).toBe(true);
    expect(el.style.backgroundImage).toContain('parts.png');
    expect(el.style.backgroundSize).toBe('300% 300%');
    expect(el.style.backgroundPosition).toBe(POS[cell]);
    expect(el.getAttribute('aria-hidden')).toBe('true');
  });
  // 只有尾巴與噴水（連同它們的描邊）會動；身體不動。
  expect(PARTS.map((n) => r.layer(n)!.dataset.part ?? null)).toEqual([null, 'tail', 'spout', 'tail', 'spout', null]);
  // 視線格只換 base（部位啟用時九格同一張臉），部位層不跟著換格。
  r.c.setGaze(0);
  expect(r.layer('body')!.style.backgroundPosition).toBe(POS[5]);
  r.c.setEmotion('critical');
  expect(r.shown('expr')).toBe(true);
  expect(r.statuses).toEqual([{ state: 'ready' }]);
});

test('動作狀態跟著情緒與反應：pending 同 warning；情緒蓋過 pending；click 不改動作', async () => {
  const r = await rig();
  const motion = () => r.stage().dataset.motion;
  expect(motion()).toBe('calm');
  for (const e of ['warning', 'critical', 'resolved', 'calm'] as const) {
    r.c.setEmotion(e);
    expect(motion()).toBe(e);
  }
  r.c.setReaction('pending');
  expect(motion()).toBe('warning');
  r.c.setEmotion('critical');
  expect(motion()).toBe('critical');
  r.c.setReaction('click');
  expect(motion()).toBe('critical');
  r.c.setReaction(null);
  r.c.setEmotion('calm');
  expect(motion()).toBe('calm');
});

test('CSS：四個狀態的尾巴與噴水各有動畫；prefers-reduced-motion 停掉部位動畫', async () => {
  await rig();
  // jest 下 emotion 走 insertRule，<style> 沒有文字；讀 CSSOM。
  const css = Array.from(document.styleSheets)
    .flatMap((sheet) => Array.from(sheet.cssRules, (rule) => rule.cssText))
    .join('\n')
    .replace(/\s+/g, '');
  for (const state of ['calm', 'warning', 'critical', 'resolved']) {
    for (const part of ['tail', 'spout']) {
      expect(css).toMatch(new RegExp(`\\[data-motion=['"]${state}['"]\\]\\[data-part=['"]${part}['"]\\]\\{(-webkit-animation:[^;]*;)?animation:`));
    }
  }
  const reduced = css.split('@media(prefers-reduced-motion:reduce)').slice(1).join();
  expect(reduced).toMatch(/\[data-part\]\{(-webkit-animation:none!important;)?animation:none!important;\}/);
});

test.each([
  ['載入失敗', () => Promise.reject(new Error('404'))],
  ['不是正方形', () => Promise.resolve({ width: 1536, height: 1024 })],
  ['尺寸與 directions 不同', () => Promise.resolve({ width: 1152, height: 1152 })],
])('部位圖%s → 退回原本的靜止角色、其餘照常、回報 degraded（不是 failed）', async (_name, parts) => {
  const r = await rig({ loadSheet: (u) => (u === 'parts.png' ? parts() : Promise.resolve(SHEET)) });
  expectStill(r);
  expect(r.statuses.at(-1)).toEqual({ state: 'degraded', reason: expect.stringContaining('尾巴與噴水') });
  r.c.setEmotion('critical');
  expect(r.shown('expr')).toBe(true);
  jest.advanceTimersByTime(4650);
  expect(r.shown('blink')).toBe(true);
});

test('部位圖慢到或不回來：角色先以靜止圖上場，到了才換', async () => {
  let release: (s: LoadedSheet) => void = () => {};
  const r = await rig({
    loadSheet: (u) => (u === 'parts.png' ? new Promise((res) => (release = res)) : Promise.resolve(SHEET)),
  });
  expectStill(r);
  expect(r.statuses).toEqual([{ state: 'ready' }]);
  release(SHEET);
  await flush();
  expect(r.shown('base')).toBe(false);
  expect(r.shown('body')).toBe(true);
});

test.each([
  ['directionsUrl', { directionsUrl: 'https://cdn.example/d.png' }],
  ['reactionsUrl', { reactionsUrl: 'my-r.png' }],
])('自訂 %s → 部位關閉：不下載部位圖、不掛部位層', async (_name, custom) => {
  const r = await rig(custom);
  expect(r.asked).not.toContain('parts.png');
  expect(PARTS.map((n) => r.layer(n))).toEqual(PARTS.map(() => null));
  expect(r.shown('base')).toBe(true);
});

test('reactions 壞掉（只剩 base 層）→ 部位也不啟用', async () => {
  // 內建三張圖在 jest 下是同一類 stub，用呼叫順序分辨：第二次要的是 reactions。
  let calls = 0;
  const r = await rig({ loadSheet: () => (++calls === 2 ? Promise.reject(new Error('404')) : Promise.resolve(SHEET)) });
  expectStill(r);
});

test('sprite 本身失敗 → 部位一層都不顯示', async () => {
  const r = await rig({
    loadSheet: (u) => (u === 'parts.png' ? Promise.resolve(SHEET) : Promise.reject(new Error('404'))),
  });
  expect(PARTS.filter((n) => r.shown(n))).toEqual([]);
  expect(r.statuses).toEqual([{ state: 'failed', reason: expect.any(String) }]);
});

test('dispose 之後才到的部位圖被丟棄：不回報、不碰 DOM', async () => {
  let reject: (e: Error) => void = () => {};
  const r = await rig({
    loadSheet: (u) => (u === 'parts.png' ? new Promise((_res, rej) => (reject = rej)) : Promise.resolve(SHEET)),
  });
  r.c.dispose();
  reject(new Error('404'));
  await flush();
  expect(r.statuses).toEqual([{ state: 'ready' }]);
  expect(r.host.childElementCount).toBe(0);
});

test('TS 常數與 manifest 的 parts 一致（素材檢查工具驗的就是畫面用的那一組）', () => {
  const m = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../img/sprite/sprite-manifest.json'), 'utf8')
  ) as { parts: { cells: string[]; origins: Record<string, [number, number]> } };
  expect(PART_LAYERS.map((l) => l.name)).toEqual(m.parts.cells);
  expect(PART_LAYERS.map((l) => l.name)).toEqual(PARTS);
  expect(PART_ORIGINS).toEqual(m.parts.origins);
});
