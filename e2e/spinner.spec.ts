import { expect, test } from '@playwright/test';
import { gotoApp } from './helpers/app';

test('a spinner turns in steps, not in every frame', async ({ page }) => {
  await gotoApp(page);
  await page.evaluate(() => {
    const spinner = document.createElement('i');
    spinner.className = 'animate-spin';
    document.body.append(spinner);
  });
  const spinner = page.locator('i.animate-spin');
  await expect(spinner).toHaveCSS('animation-name', 'spin');
  await expect(spinner).toHaveCSS('animation-timing-function', 'steps(8)');
});
