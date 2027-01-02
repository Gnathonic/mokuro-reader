<script lang="ts">
  /**
   * "37 of 204 pages on this device", for a volume that streams. The line keeps
   * its height while nothing is kept: pages arrive during a download, and the
   * row or card must not grow under the pointer. Nor in width: it takes what the
   * others leave (`w-0 min-w-full`), or a narrow row pushes its buttons off the screen.
   */
  import { cachedPages } from '#lib/reader/pages/index.js';

  interface Props {
    /** The page folder's path, as the cloud spells it. */
    path: string;
    /** 0 = not known yet. */
    pageCount: number;
  }

  let { path, pageCount }: Props = $props();

  let kept = $derived($cachedPages.get(path)?.pages ?? 0);
  let text = $derived.by(() => {
    if (kept === 0) return '';
    const total = Math.max(kept, pageCount);
    const known =
      pageCount > 0 ? `${kept} of ${total} pages` : `${kept} page${kept > 1 ? 's' : ''}`;
    return `${known} on this device`;
  });
</script>

<p
  data-testid="kept-pages"
  class="h-4 w-0 min-w-full truncate text-xs text-gray-500 dark:text-gray-400"
>
  {#key text}<span>{text}</span>{/key}
</p>
