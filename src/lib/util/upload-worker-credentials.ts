import { normalizeVolumeTitleKey } from '#lib/metadata/series-key.js';
import type { SyncProvider } from './sync/provider-interface';

/**
 * The credential/target plumbing every WORKER-driven upload shares, extracted
 * from `backup-queue.ts` so the sidecar backfill's worker feed reuses the same
 * code — and, critically, the same per-`provider:series` lock map. Two queues
 * preparing the same series folder concurrently is exactly the race the lock
 * exists for (on MEGA a mkdir race creates a DUPLICATE series folder — see
 * `mega-core.ts`'s "Never mkdir here" comment), so splitting the map per
 * caller would reopen it.
 */

// Series upload target preparation in flight (provider-agnostic), so concurrent
// workers never race to prepare the same provider+series target.
// Maps "provider:<folded series title>" -> the running preparation: every spelling of
// a series is one folder unless the store lists several. Only while it runs: a
// folder id kept longer outlives the folder. A trashed folder still takes
// uploads, so the next backup after a series delete, rename or merge would
// "succeed" into the trash.
const seriesFolderLocks = new Map<
  string,
  { seriesTitle: string; target: Promise<Record<string, any> | void> }
>();

export async function prepareSeriesUploadTarget(
  provider: SyncProvider,
  seriesTitle: string
): Promise<Record<string, any> | void> {
  if (!provider.prepareUploadTarget) return;

  const lockKey = `${provider.type}:${normalizeVolumeTitleKey(seriesTitle)}`;
  let running = seriesFolderLocks.get(lockKey);
  while (running) {
    if (running.seriesTitle === seriesTitle) return await running.target;
    // Another spelling: wait, then ask for this one. The provider finds the
    // folder just made, or this title's own where both are listed.
    await running.target.catch(() => {});
    running = seriesFolderLocks.get(lockKey);
  }

  const lockPromise = (async () => provider.prepareUploadTarget!(seriesTitle))();
  seriesFolderLocks.set(lockKey, { seriesTitle, target: lockPromise });
  try {
    return await lockPromise;
  } finally {
    seriesFolderLocks.delete(lockKey);
  }
}

export async function getUploadWorkerCredentials(
  provider: SyncProvider,
  seriesTitle: string
): Promise<Record<string, any>> {
  const baseCredentials = provider.getWorkerUploadCredentials
    ? await provider.getWorkerUploadCredentials()
    : {};

  const targetData = await prepareSeriesUploadTarget(provider, seriesTitle);
  return { ...baseCredentials, ...(targetData || {}) };
}
