/**
 * Whether the command palette is open. Shared so anything can open it (the sidebar's search
 * button, a keyboard shortcut, an empty state) without holding a reference to the component.
 */
export const palette = $state({ open: false });
