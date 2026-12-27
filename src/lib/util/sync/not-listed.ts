import { writable } from 'svelte/store';
import type { ProviderType } from './provider-interface';

/**
 * The provider whose library the last sync could not list: that sync wrote
 * nothing. The cloud screen says so until a sync lists the library again. A
 * connect and a sign-out clear it (`cacheManager`).
 */
export const notListed = writable<ProviderType | null>(null);
