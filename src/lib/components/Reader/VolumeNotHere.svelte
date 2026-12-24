<script lang="ts">
  /**
   * A volume whose pages are not on this device and that cannot be streamed now:
   * an archive to download, or a stream of an account that is not signed in.
   */
  import { streamScopeOf } from '#lib/catalog/stream-scope.js';
  import type { VolumeMetadata } from '#lib/types/index.js';
  import { navigateBack } from '#lib/util/hash-router.js';
  import { activeProviderStatus } from '#lib/util/sync/active-provider-status.js';
  import { PROVIDER_SHORT_LABELS } from '#lib/util/sync/provider-display.js';
  import { providerManager } from '#lib/util/sync/provider-manager.js';

  interface Props {
    volume: VolumeMetadata;
  }
  let { volume }: Props = $props();

  // Only to tell where it streamed from. `streamOf` stays the test for reading it.
  let marker = $derived(volume.stream);

  let words = $derived.by(() => {
    void $activeProviderStatus;
    const provider = providerManager.getActiveProvider();
    const from = marker && PROVIDER_SHORT_LABELS[marker.provider];
    if (from && !provider) {
      return ['This volume is not on this device', `Connect to ${from} to read it.`];
    }
    const scope = provider && streamScopeOf(provider);
    if (from && scope && scope !== marker?.account_scope) {
      return [
        'This volume streams from another account.',
        `Sign in to that ${from} account to read it.`
      ];
    }
    return [
      'This volume is not on this device',
      'Download it again from the series page to read it.'
    ];
  });
</script>

<div class="flex h-screen w-screen flex-col items-center justify-center gap-4 text-center">
  {#key words}
    <p class="text-lg text-gray-400">{words[0]}</p>
    <p class="text-sm text-gray-500">{words[1]}</p>
  {/key}
  <button
    class="rounded bg-primary-600 px-4 py-2 text-white hover:bg-primary-700"
    onclick={() => navigateBack()}
  >
    Go Back
  </button>
</div>
