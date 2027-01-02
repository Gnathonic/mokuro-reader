<script lang="ts">
  import { devices } from '#lib/reading-history/device-stats.js';
  import { offerDeviceName } from '#lib/reading-history/position-offer.js';
  import { answerPosition, positionPlan, showsChip } from '#lib/reading-history/position-store.js';
  import type { PageTotal } from '#lib/catalog/volume-state.js';

  /**
   * The volume card's reminder of an unanswered cross-device position offer,
   * once the reader's prompts for it are used up (phase 2c). Its buttons
   * answer it in place without opening the volume. The tooltip names where
   * that reading happened (phase 4). The chip's own text stays short, so
   * nothing on the card moves when the device list loads.
   */
  let { volumeId, pageCount }: { volumeId: string; pageCount: PageTotal } = $props();

  let plan = $derived(positionPlan(volumeId));
  let answered = $state<number | null>(null);
  let offer = $derived(
    $plan.offer && $plan.offer.at !== answered && showsChip(volumeId, $plan.offer)
      ? $plan.offer
      : null
  );
  // Lazy: read (and the device list subscribed) only while a chip is shown.
  let where = $derived(
    !offer
      ? ''
      : offer.ownDevice
        ? 'this device'
        : (offerDeviceName(offer, $devices) ?? 'another device')
  );

  function answer(event: MouseEvent, kind: 'jump' | 'stay') {
    event.stopPropagation();
    event.preventDefault();
    const current = offer;
    if (!current) return;
    answered = current.at;
    void answerPosition(volumeId, current, kind, pageCount);
  }
</script>

{#if offer}
  <span
    data-testid="position-offer-chip"
    class="inline-flex items-center gap-1 rounded bg-primary-100 px-1.5 py-0.5 text-xs text-primary-800 dark:bg-primary-900 dark:text-primary-200"
    title="Read on {where}"
  >
    Also read to p.{offer.page}
    <button
      class="rounded px-1 font-medium hover:bg-primary-200 dark:hover:bg-primary-500/20"
      aria-label="Go to page {offer.page}"
      onclick={(e) => answer(e, 'jump')}
    >
      Go
    </button>
    <button
      class="rounded px-1 hover:bg-primary-200 dark:hover:bg-primary-500/20"
      aria-label="Stay where you are"
      onclick={(e) => answer(e, 'stay')}
    >
      Stay
    </button>
  </span>
{/if}
