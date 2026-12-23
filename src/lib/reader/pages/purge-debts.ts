/**
 * Accounts that signed out and whose streamed data may still be here. Written
 * down first, in a module `provider-manager.ts` always has: the tab can close,
 * the database fail, or the chunk with the purge itself not load. `payPurges`
 * comes back to what is left.
 */
const OWED_KEY = 'stream_purge_owed';

export function owedPurges(): string[] {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(OWED_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((scope) => typeof scope === 'string') : [];
  } catch {
    return [];
  }
}

export function setOwedPurges(scopes: Iterable<string>): void {
  const list = [...new Set(scopes)];
  if (list.length > 0) globalThis.localStorage?.setItem(OWED_KEY, JSON.stringify(list));
  else globalThis.localStorage?.removeItem(OWED_KEY);
}

export function owePurge(scopes: string[]): void {
  if (scopes.length > 0) setOwedPurges([...owedPurges(), ...scopes]);
}
