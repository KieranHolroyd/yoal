<script lang="ts">
	import LogExplorer from '#lib/logs/LogExplorer.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import AiGate from '../_lib/AiGate.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
</script>

<svelte:head>
	<title>Logs · AI · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.ai.logs"
		title="Logs"
		description="Failed gateway requests, your model servers' output and why a server did not start. Successful requests appear only when a policy turns on metadata or full logging."
	/>

	<AiGate area={data.aiArea}>
		{#if data.scopes.length > 0}
			<LogExplorer
				scopes={data.scopes}
				locked
				lockedLabel="AI gateway and model servers"
				urlPrefix=""
				defaultTime={{ kind: 'relative', value: '24h' }}
				defaultColumns={['time', 'level', 'service']}
				filename="ai-logs"
				canRead={data.canRead}
				emptyHint="Nothing yet. The gateway ships request lines every couple of seconds, and a model server's output arrives once it starts."
			/>
		{:else}
			<p class="text-sm text-muted-foreground">
				{data.canRead
					? 'No AI logs are visible to this account.'
					: 'This account does not have the logs:read permission.'}
			</p>
		{/if}
	</AiGate>
</div>
