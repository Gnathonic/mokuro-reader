/**
 * Who owns the Escape key. The app-wide handler in `+layout.svelte` turns
 * Escape into "back", and its window listener runs BEFORE those of the view on
 * screen (it was there first), so a view cannot stop it from its own listener.
 * A view that has something of its own for Escape to close registers a claim,
 * and the app-wide handler stands down while one holds.
 */
const claims = new Set<() => boolean>();

/** `holds` is asked at every Escape. Returns the unregister function. */
export function claimEscape(holds: () => boolean): () => void {
  claims.add(holds);
  return () => {
    claims.delete(holds);
  };
}

export function escapeClaimed(): boolean {
  return [...claims].some((holds) => holds());
}
