import * as fs from 'fs';
import * as path from 'path';

import { test, expect } from '@grafana/plugin-e2e';

/**
 * 尾巴與噴水（規格 §11）在真的瀏覽器裡：部位圖載得到、動畫真的掛上、臉的圖層與部位層同一個框、
 * `prefers-reduced-motion` 停得掉、部位圖載不到時退回原本的靜止角色。
 */
const PANEL = 'Mascot（G-ADR004-1 / alertState 探測）';

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`尾巴與噴水的動畫（reducedMotion: ${reducedMotion}）`, async ({
    page,
    gotoDashboardPage,
    readProvisionedDashboard,
  }) => {
    await page.emulateMedia({ reducedMotion });
    const dashboard = await readProvisionedDashboard({ fileName: 'augur-poc.json' });
    const view = await gotoDashboardPage(dashboard);
    const panel = view.getPanelByTitle(PANEL).locator;
    const layer = (n: string) => panel.locator(`[data-layer="${n}"]`);

    await expect(layer('tail')).toBeVisible({ timeout: 60_000 });
    await expect(layer('spout')).toBeVisible();
    await expect(layer('base')).toBeHidden();
    for (const n of ['tail', 'spout']) {
      const animation = await layer(n).evaluate((el) => getComputedStyle(el).animationName);
      if (reducedMotion === 'reduce') {
        expect(animation).toBe('none');
      } else {
        expect(animation).not.toBe('none');
      }
    }
    // 身體不動；它與臉的表情層佔同一個框。
    expect(await layer('body').evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
    const box = (n: string) =>
      layer(n).evaluate((el) => {
        const h = el as HTMLElement;
        return [h.offsetLeft, h.offsetTop, h.offsetWidth, h.offsetHeight];
      });
    expect(await box('expr')).toEqual(await box('body'));
  });
}

test('部位圖載不到 → 靜止角色照常顯示', async ({ page, gotoDashboardPage, readProvisionedDashboard }) => {
  // production 檔名是 [hash].png：在 dist/ 裡用位元組找出部位圖的那一個。
  const root = path.resolve(__dirname, '..');
  const parts = fs.readFileSync(path.join(root, 'src/img/sprite/parts.png'));
  const built = fs
    .readdirSync(path.join(root, 'dist'))
    .find((f) => f.endsWith('.png') && fs.readFileSync(path.join(root, 'dist', f)).equals(parts));
  expect(built, 'dist/ 裡沒有部位圖 —— 先 npm run build').toBeDefined();
  let blocked = 0;
  await page.route(`**/${built}*`, (route) => {
    blocked++;
    return route.abort();
  });

  const dashboard = await readProvisionedDashboard({ fileName: 'augur-poc.json' });
  const view = await gotoDashboardPage(dashboard);
  const panel = view.getPanelByTitle(PANEL).locator;
  await expect(panel.getByTestId('sprite-fault-chip')).toContainText('尾巴與噴水', { timeout: 60_000 });
  await expect(panel.locator('[data-layer="base"]')).toBeVisible();
  await expect(panel.locator('[data-layer="tail"]')).toBeHidden();
  expect(blocked).toBeGreaterThan(0);
});
