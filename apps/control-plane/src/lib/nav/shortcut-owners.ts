/**
 * Who answers ⌘K / Ctrl+K (D317).
 *
 * The key opens the dashboard's "Jump to…" palette, except while a tool that had the key first is
 * in use: the Logs Explorer (its saved queries) and the database Studio (its tree filter). Each
 * such tool registers a test here, and the palette stands aside while any test passes. Asking,
 * rather than racing on `event.defaultPrevented`, keeps the answer the same whichever listener
 * the browser happens to call first (that order follows which component mounted first).
 *
 * Browser-only state: tools register when they mount and withdraw when they are destroyed.
 */
const owners = new Set<() => boolean>();

/** Keep the key while `owns()` is true. Returns the function that withdraws the claim. */
export function claimPaletteShortcut(owns: () => boolean): () => void {
	owners.add(owns);
	return () => {
		owners.delete(owns);
	};
}

/** Whether a tool on the page wants the key right now. */
export function paletteShortcutClaimed(): boolean {
	for (const owns of owners) if (owns()) return true;
	return false;
}
