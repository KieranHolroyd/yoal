<script lang="ts">
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';

	/** The OpenAI-compatible base URL with a copy button. */
	let { url, class: className = '' }: { url: string; class?: string } = $props();
</script>

<InputGroup.Root class="bg-card {className}">
	<InputGroup.Addon>
		<InputGroup.Text class="font-mono text-xs text-muted-foreground">base URL</InputGroup.Text>
	</InputGroup.Addon>
	<InputGroup.Input readonly value={url} class="font-mono text-xs" aria-label="Gateway base URL" />
	<InputGroup.Addon align="inline-end">
		<CopyButton value={url} label="Copy" variant="ghost" size="xs" />
	</InputGroup.Addon>
</InputGroup.Root>
