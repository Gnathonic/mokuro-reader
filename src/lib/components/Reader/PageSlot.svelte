<script lang="ts">
  /** One page of the reader: the page itself, or for a streamed one that is not here, why. */
  import type { ComponentProps } from 'svelte';
  import MangaPage from './MangaPage.svelte';
  import PageNotice from './PageNotice.svelte';
  import type { PageSourceView } from './page-source-view.svelte';

  interface Props extends Omit<ComponentProps<typeof MangaPage>, 'src' | 'pageIndex'> {
    source: PageSourceView;
    /** 0-based page index within the volume */
    pageIndex: number;
    /** Screen pixels per page pixel, before any zoom of the user's. */
    scale: number;
    rtl: boolean;
  }
  let { source, pageIndex, scale, rtl, page, ...rest }: Props = $props();

  let file = $derived(source.file(pageIndex));
</script>

{#if file || !source.streamed}
  <MangaPage {...rest} {page} {pageIndex} src={file} />
{:else}
  <PageNotice
    {page}
    {pageIndex}
    status={source.state(pageIndex)}
    provider={source.provider}
    {scale}
    {rtl}
    onRetry={() => source.source.retry(pageIndex)}
  />
{/if}
