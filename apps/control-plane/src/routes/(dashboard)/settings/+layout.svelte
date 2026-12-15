<script lang="ts">
	/**
	 * Sections are listed in the main sidebar, which swaps to the Settings or the Platform pane
	 * while one is open (see the dashboard layout and `_lib/subnav.ts`). The pane and the
	 * breadcrumbs name the area, so a page has one heading, its section's (`SettingsHeader`), and
	 * no area banner above it.
	 */
	let { children } = $props();
</script>

<div class="w-full max-w-5xl min-w-0 space-y-6">
	{@render children()}
</div>
