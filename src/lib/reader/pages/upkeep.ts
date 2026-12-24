import { miscSettings } from '#lib/settings/misc.js';
import { pageCache } from './page-cache';
import { dropOtherAccounts, payPurges } from './purge';

const DAY = 24 * 60 * 60 * 1000;
/** After the catalog has loaded, whatever the browser's idea of idle is. */
const START_AFTER_MS = 10_000;

let running = false;

/**
 * Once per app start: finish interrupted sign-outs, expire what was not opened
 * for 30 days, keep to the space the user allows; then once a day. Reads one
 * empty table in a library that never streamed.
 */
export function startPageUpkeep(): void {
  if (running) return;
  running = true;
  dropOtherAccounts();
  const upkeep = () => {
    const work = async () => {
      await payPurges();
      await pageCache.sweep();
    };
    work().catch((error) => console.warn('[Streaming] upkeep failed:', error));
  };
  setTimeout(() => {
    if (typeof requestIdleCallback === 'function')
      requestIdleCallback(upkeep, { timeout: START_AFTER_MS });
    else upkeep();
  }, START_AFTER_MS);
  setInterval(upkeep, DAY);

  let space: unknown;
  miscSettings.subscribe(({ streamCacheMB }) => {
    const changed = space !== undefined && space !== streamCacheMB;
    space = streamCacheMB;
    // Less space, or none at all, counts from now on.
    if (changed) void pageCache.shrink().catch(() => {});
  });
}
