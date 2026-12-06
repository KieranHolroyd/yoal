<script lang="ts">
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import CodeBlock from '../../_lib/CodeBlock.svelte';
	import { snippet, SNIPPET_FILES, type SnippetInput, type SnippetLang } from './snippets.js';

	/** One request in curl, JavaScript and Python, with the language remembered while the page is open. */
	let { input }: { input: SnippetInput } = $props();

	let lang = $state<SnippetLang>('curl');
	const langs: Array<{ id: SnippetLang; label: string }> = [
		{ id: 'curl', label: 'curl' },
		{ id: 'javascript', label: 'JavaScript' },
		{ id: 'python', label: 'Python' }
	];
</script>

<Tabs.Root bind:value={lang}>
	<Tabs.List>
		{#each langs as item (item.id)}
			<Tabs.Trigger value={item.id}>{item.label}</Tabs.Trigger>
		{/each}
	</Tabs.List>
	{#each langs as item (item.id)}
		<Tabs.Content value={item.id} class="pt-2">
			<CodeBlock code={snippet(item.id, input)} label={SNIPPET_FILES[item.id]} />
		</Tabs.Content>
	{/each}
</Tabs.Root>
