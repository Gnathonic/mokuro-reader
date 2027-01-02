import { expect, test } from '@playwright/test';
import { gotoApp } from './helpers/app';
import { counter, installVolume, openVolume } from './helpers/positions';

test('the Mobile profile can open and turn pages without the Fullscreen API', async ({ page }) => {
  // Mobile requests fullscreen on mount. On iPhone the method itself is missing.
  await page.addInitScript(() => {
    localStorage.setItem('currentProfile', 'Mobile');
    Object.defineProperty(Element.prototype, 'requestFullscreen', { value: undefined });
  });
  await gotoApp(page);
  await installVolume(page);
  await openVolume(page);
  await expect(counter(page, 1)).toBeVisible({ timeout: 20_000 });

  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.keyboard.press('f');
  await page.keyboard.press('ArrowLeft');
  await expect(counter(page, 2)).toBeVisible();
  expect(errors).toEqual([]);
});
