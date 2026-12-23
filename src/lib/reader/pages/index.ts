import { readable, type Readable } from 'svelte/store';
import type { VolumeData, VolumeMetadata } from '#lib/types/index.js';
import { notBuilt } from '#lib/util/not-built.js';
import type { PageFile, PageFolder } from '#lib/util/sync/provider-interface.js';
import type { PageSource } from './types';

// Signatures only: WP4 replaces every body here (streaming design, 9.1).

export * from './types';

export function openPageSource(_volume: VolumeMetadata, _data: VolumeData): PageSource {
  return notBuilt('openPageSource');
}

/**
 * One page for an install: from the page cache when still valid, else fetched
 * into it. The first one protects the folder's pages (`installing_at`), so an
 * install that fails or is cancelled ends without a call: its pages stay for the
 * next try, 24 hours protected. One that saved ends with {@link dropStreamedPages}.
 */
export async function fetchPageForInstall(
  _folder: PageFolder,
  _page: PageFile,
  _signal: AbortSignal
): Promise<File> {
  return notBuilt('fetchPageForInstall');
}

/** Pages kept on this device per page folder path, of the active account. */
export const cachedPages: Readable<Map<string, { pages: number; bytes: number }>> = readable(
  new Map()
);

/**
 * One volume is no longer streamed: its cached pages, their `page_cache` row and
 * its `page_locations` go. Called AFTER an install or an import saved it and
 * after a delete from this device; the `volumes` row is the caller's. An open
 * source of the folder keeps the pages it has.
 */
export async function dropStreamedPages(_scope: string, _path: string): Promise<void> {
  notBuilt('dropStreamedPages');
}

/**
 * A sign-out: everything streaming keeps of these accounts goes, pages,
 * locations, verdicts and (`dropStreamText`) the text of volumes not installed;
 * open sources of them are disposed. `provider-manager.ts` calls it on BOTH its
 * ways out, `logout` and the switch in `setCurrentProvider`, and then
 * `forgetStreamScope`. The scopes are `streamScopeOf` the provider, taken BEFORE
 * `provider.logout()` (nobody can tell it after), and `lastStreamScope`. An
 * expired session is no sign-out.
 */
export async function purgeStreams(_scopes: string[]): Promise<void> {
  notBuilt('purgeStreams');
}

/**
 * Something inside this page folder changed (Drive's change feed): an open
 * source of it lists the folder again. Nothing happens when none is open.
 */
export function relist(_path: string): void {
  notBuilt('relist');
}

/** Drops every streamed page kept here. Resolves with the bytes freed. */
export async function freeStreamedPages(): Promise<number> {
  return 0;
}
