/**
 * Cancelling a provider's uploads without importing the upload machinery.
 *
 * A provider's logout has to stop that account's uploads before it ends the
 * session, but the providers sit underneath the backup queue in the module
 * graph (the queue imports the cloud manager, which imports the providers).
 * So the queue registers its canceller here when it loads, and a provider
 * calls `cancelProviderUploads` without knowing who listens. When the queue
 * was never loaded, nothing of it is running and there is nothing to cancel.
 */
import type { ProviderType } from './provider-interface';

/** Cancels `provider`'s queued and in-flight uploads, and resolves once they are dropped. */
export type UploadCanceller = (provider: ProviderType, reason: string) => void | Promise<void>;

const cancellers = new Map<UploadCanceller, { atEverySignOut: boolean }>();

/**
 * Register `canceller`; returns the function that unregisters it.
 * `atEverySignOut`: its uploads go on for minutes, file by file, and must not
 * outlive the sign-in they were asked for. Without it only a provider that calls
 * {@link cancelProviderUploads} itself (MEGA) ends them.
 */
export function registerUploadCanceller(
  canceller: UploadCanceller,
  { atEverySignOut = false } = {}
): () => void {
  cancellers.set(canceller, { atEverySignOut });
  return () => {
    cancellers.delete(canceller);
  };
}

/**
 * Cancel every upload to `provider`. A canceller that throws is logged and
 * the others still run: a logout must not be stopped by its own cleanup.
 */
export function cancelProviderUploads(
  provider: ProviderType,
  reason = 'Upload cancelled'
): Promise<void> {
  return cancel([...cancellers.keys()], provider, reason);
}

/** Before `provider` signs out, whichever it is: for the provider manager. */
export function cancelUploadsAtSignOut(provider: ProviderType): Promise<void> {
  const asked = [...cancellers].filter(([, { atEverySignOut }]) => atEverySignOut);
  return cancel(
    asked.map(([canceller]) => canceller),
    provider,
    'Upload cancelled: signed out'
  );
}

async function cancel(
  chosen: UploadCanceller[],
  provider: ProviderType,
  reason: string
): Promise<void> {
  for (const canceller of chosen) {
    try {
      await canceller(provider, reason);
    } catch (error) {
      console.error(`[uploads] cancelling ${provider} uploads failed:`, error);
    }
  }
}
