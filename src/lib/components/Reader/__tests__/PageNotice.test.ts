import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import type { PageState } from '#lib/reader/pages/types.js';
import type { Page } from '#lib/types/index.js';
import type { ProviderType } from '#lib/util/sync/provider-interface.js';

const h = vi.hoisted(() => ({ signInAgain: vi.fn() }));
vi.mock('../sign-in', () => ({ signInAgain: h.signInAgain }));

import PageNotice from '../PageNotice.svelte';
import PageSlot from '../PageSlot.svelte';
import { FakePageSource } from '../__fixtures__/fake-page-source';
import { PageSourceView } from '../page-source-view.svelte';

const page: Page = {
  version: '',
  img_path: '',
  img_width: 2000,
  img_height: 3000,
  blocks: [{ box: [0, 0, 9, 9], vertical: true, font_size: 9, lines: ['本文'] }]
};

function notice(status: PageState, provider: ProviderType = 'webdav') {
  const onRetry = vi.fn();
  const { container } = render(PageNotice, {
    page,
    pageIndex: 3,
    status,
    provider,
    scale: 0.25,
    rtl: true,
    onRetry
  });
  return { onRetry, container, text: () => container.querySelector('p')?.textContent?.trim() };
}

let onLine = true;
beforeEach(() => {
  onLine = true;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => onLine);
  h.signInAgain.mockReset();
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:page');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PageNotice', () => {
  const cases: [PageState, string, string | null][] = [
    [{ kind: 'waiting', reason: 'unreachable' }, 'Cannot reach WebDAV.', 'Try again'],
    [
      { kind: 'waiting', reason: 'sign-in' },
      'Sign in to WebDAV again to load this page.',
      'Sign in'
    ],
    [{ kind: 'failed', reason: 'server' }, 'This page could not be loaded.', 'Try again'],
    [
      { kind: 'failed', reason: 'refused' },
      'WebDAV did not allow this page to be read.',
      'Try again'
    ],
    [
      { kind: 'failed', reason: 'not-an-image' },
      'This file is not an image the reader supports.',
      null
    ],
    [{ kind: 'missing' }, 'This page is not in the folder. It may still be uploading.', 'Try again']
  ];
  it.each(cases)('%o', (status, text, button) => {
    const shown = notice(status);
    expect(shown.text()).toBe(text);
    expect(screen.queryByRole('button')?.textContent?.trim() ?? null).toBe(button);
  });

  it('says that the device is offline', () => {
    onLine = false;
    expect(notice({ kind: 'waiting', reason: 'unreachable' }).text()).toBe(
      'You are offline. This page is not on this device yet.'
    );
  });

  it('shows a spinner and no words while the page loads', () => {
    const { container, text } = notice({ kind: 'loading' });
    expect(text()).toBeUndefined();
    expect(container.querySelector('.late')).not.toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('has the size of the page, and words of the usual size', () => {
    const box = notice({ kind: 'missing' }).container.querySelector<HTMLElement>(
      '[data-page-index="3"]'
    )!;
    expect(box.style.width).toBe('2000px');
    expect(box.style.height).toBe('3000px');
    expect(box.querySelector<HTMLElement>('[role="status"]')!.style.transform).toBe('scale(4)');
  });

  it('asks for the page again, and signs in inside the click', async () => {
    const failed = notice({ kind: 'failed', reason: 'server' });
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(failed.onRetry).toHaveBeenCalledOnce();
    cleanup();

    const signedOut = notice({ kind: 'waiting', reason: 'sign-in' }, 'filesystem');
    await fireEvent.click(screen.getByRole('button', { name: 'Allow access' }));
    expect(h.signInAgain).toHaveBeenCalledExactlyOnceWith('filesystem');
    expect(signedOut.onRetry).not.toHaveBeenCalled();
  });

  it('keeps the keys that press its button from turning the page', async () => {
    notice({ kind: 'missing' });
    const turned = vi.fn();
    window.addEventListener('keydown', turned);
    const button = screen.getByRole('button');
    await fireEvent.keyDown(button, { key: ' ' });
    await fireEvent.keyDown(button, { key: 'Enter' });
    expect(turned).not.toHaveBeenCalled();
    await fireEvent.keyDown(button, { key: 'ArrowLeft' });
    expect(turned).toHaveBeenCalledOnce();
    window.removeEventListener('keydown', turned);
  });
});

describe('PageSlot', () => {
  const open = (source: FakePageSource) =>
    render(PageSlot, {
      source: new PageSourceView(source, 'webdav'),
      page,
      pageIndex: 1,
      volumeUuid: 'v',
      scale: 1,
      rtl: true
    }).container;

  it('puts the page where the notice was, and its text only then', () => {
    const source = new FakePageSource(3);
    const container = open(source);
    expect(container.querySelector('[data-page-state="loading"]')).not.toBeNull();
    expect(container.querySelector('.textBox')).toBeNull();

    source.arrive(1);
    flushSync();
    expect(container.querySelector('[data-page-state]')).toBeNull();
    expect(container.querySelector('.textBox')).not.toBeNull();
  });

  it('tries this page again, no other', async () => {
    const source = new FakePageSource(3);
    open(source);
    source.set(1, { kind: 'failed', reason: 'server' });
    flushSync();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(source.retried).toEqual([1]);
  });
});
