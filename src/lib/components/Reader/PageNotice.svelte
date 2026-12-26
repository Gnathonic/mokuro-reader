<script lang="ts">
  /**
   * A streamed page that is not here: it has the page's size and says why, in the
   * page's place. Nothing in the reader moves when the page arrives.
   */
  import { Spinner } from 'flowbite-svelte';
  import { innerHeight, innerWidth, online } from 'svelte/reactivity/window';
  import type { PageState } from '#lib/reader/pages/types.js';
  import type { Page } from '#lib/types/index.js';
  import { PROVIDER_SHORT_LABELS } from '#lib/util/sync/provider-display.js';
  import type { ProviderType } from '#lib/util/sync/provider-interface.js';
  import { signInAgain } from './sign-in';

  interface Props {
    page: Page;
    /** 0-based page index within the volume */
    pageIndex: number;
    status: PageState;
    provider: ProviderType | null;
    /** Screen pixels per page pixel: the words keep their size whatever the page's is. */
    scale: number;
    rtl: boolean;
    onRetry: () => void;
  }
  let { page, pageIndex, status, provider, scale, rtl, onRetry }: Props = $props();

  // A page larger than the screen says it where it is seen first: at its top, on
  // the side reading starts.
  let width = $derived(Math.min(page.img_width * scale, innerWidth.current ?? Infinity));
  let height = $derived(Math.min(page.img_height * scale, innerHeight.current ?? Infinity));

  let place = $derived(provider ? PROVIDER_SHORT_LABELS[provider] : 'the cloud');
  let text = $derived.by(() => {
    switch (status.kind) {
      case 'waiting':
        if (status.reason === 'sign-in') {
          return provider === 'filesystem'
            ? `Allow access to your ${place} again to load this page.`
            : `Sign in to ${place} again to load this page.`;
        }
        return online.current === false
          ? 'You are offline. This page is not on this device yet.'
          : `Cannot reach ${place}.`;
      case 'failed':
        if (status.reason === 'refused') return `${place} did not allow this page to be read.`;
        if (status.reason === 'not-an-image') {
          return 'This file is not an image the reader supports.';
        }
        return 'This page could not be loaded.';
      case 'missing':
        return 'This page is not in the folder. It may still be uploading.';
      default:
        return null;
    }
  });
  let button = $derived.by(() => {
    if (status.kind === 'waiting' && status.reason === 'sign-in') {
      return provider === 'filesystem' ? 'Allow access' : 'Sign in';
    }
    // A file of Local Folder can be another one by now, and nothing tells the reader.
    const final = status.kind === 'failed' && status.reason === 'not-an-image';
    return final && provider !== 'filesystem' ? null : 'Try again';
  });

  /** The button had the keyboard when it was pressed. It is not there while the page loads. */
  let hadFocus = false;

  function press({ currentTarget }: MouseEvent) {
    hadFocus = document.activeElement === currentTarget;
    if (status.kind === 'waiting' && status.reason === 'sign-in') {
      if (provider) void signInAgain(provider);
    } else {
      onRetry();
    }
  }

  /** The next Space would turn the page otherwise. */
  function takeFocusBack(button: HTMLElement) {
    if (hadFocus && document.activeElement === document.body) button.focus({ preventScroll: true });
    hadFocus = false;
  }

  /** The reader turns the page on Space, from a listener on the window. */
  function keepPress(event: KeyboardEvent) {
    if (event.key === ' ' || event.key === 'Enter') event.stopPropagation();
  }
</script>

<div
  class="relative"
  data-page-index={pageIndex}
  data-page-state={status.kind}
  style:width={`${page.img_width}px`}
  style:height={`${page.img_height}px`}
>
  <div
    class="absolute top-0 flex flex-col items-center justify-center gap-4 p-4 text-center text-base text-gray-100"
    class:from-right={rtl}
    style:width={`${width}px`}
    style:height={`${height}px`}
    style:transform={`scale(${1 / scale})`}
    role="status"
  >
    {#key text}
      {#if text}
        <p class="max-w-xs">{text}</p>
        {#if button}
          <button
            class="rounded bg-primary-600 px-4 py-2 text-white hover:bg-primary-700"
            use:takeFocusBack
            onclick={press}
            onkeydown={keepPress}
          >
            {button}
          </button>
        {/if}
      {:else}
        <div class="late"><Spinner size="12" /></div>
      {/if}
    {/key}
  </div>
</div>

<style>
  [role='status'] {
    left: 0;
    transform-origin: top left;
  }
  [role='status'].from-right {
    left: auto;
    right: 0;
    transform-origin: top right;
  }

  /* Most pages are here sooner than this: no spinner flashes up on every turn. */
  .late {
    animation: appear 0s 300ms both;
  }
  @keyframes appear {
    from {
      visibility: hidden;
    }
    to {
      visibility: visible;
    }
  }
</style>
