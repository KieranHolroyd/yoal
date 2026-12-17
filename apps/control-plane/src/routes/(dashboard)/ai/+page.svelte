<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import BotIcon from '@lucide/svelte/icons/bot';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleIcon from '@lucide/svelte/icons/circle';
	import FlaskConicalIcon from '@lucide/svelte/icons/flask-conical';
	import GlobeIcon from '@lucide/svelte/icons/globe';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import EmptyState from '../_lib/EmptyState.svelte';
	import PageHeader from '../_lib/PageHeader.svelte';
	import StatStrip from '../_lib/service/StatStrip.svelte';
	import Panel from '../_lib/Panel.svelte';
	import AiGate from './_lib/AiGate.svelte';
	import GatewayUrl from './_lib/GatewayUrl.svelte';
	import RecentAiLogs from './_lib/RecentAiLogs.svelte';
	import SharedModels from './_lib/SharedModels.svelte';
	import { aiStatusTone, compact, engineLabel, taskLabel } from './_lib/ai.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const area = $derived(data.aiArea);
	const totals = $derived(data.usage?.totals ?? null);

	const hasModel = $derived(
		data.servers.length > 0 || data.shared.some((item) => item.enabledForOrg)
	);
	const hasKey = $derived(data.keyCount > 0);
	const hasTraffic = $derived((totals?.requests ?? 0) > 0);
	const steps = $derived([
		{
			done: hasModel,
			title: 'Have a model to call',
			body: 'Use a shared model, or start a server from the catalogue.',
			href: resolve('/(dashboard)/ai/servers'),
			cta: 'Servers'
		},
		{
			done: hasKey,
			title: 'Create a key',
			body: 'A yoal_ai_ key can call models and nothing else.',
			href: resolve('/(dashboard)/ai/keys'),
			cta: 'Keys'
		},
		{
			done: hasTraffic,
			title: 'Send a request',
			body: 'Point any OpenAI SDK at the base URL above.',
			href: resolve('/(dashboard)/ai/playground'),
			cta: 'Playground'
		}
	]);
	const setupDone = $derived(steps.every((step) => step.done));

	const tokens = $derived((totals?.inputTokens ?? 0) + (totals?.outputTokens ?? 0));
	const errorRate = $derived(
		totals && totals.requests > 0 ? ((totals.errors / totals.requests) * 100).toFixed(1) : null
	);
	const stats = $derived([
		{
			label: 'Requests',
			value: compact(totals?.requests ?? 0),
			caption: errorRate ? `${errorRate}% failed` : 'none failed'
		},
		{
			label: 'Tokens',
			value: compact(tokens),
			caption: `${compact(totals?.inputTokens ?? 0)} in · ${compact(totals?.outputTokens ?? 0)} out`
		},
		{
			label: 'Images & pages',
			value: compact((totals?.images ?? 0) + (totals?.pages ?? 0)),
			caption: `${compact(totals?.images ?? 0)} images · ${compact(totals?.pages ?? 0)} pages`
		},
		{
			label: 'Audio',
			value: compact(Math.round(totals?.audioSeconds ?? 0)),
			unit: 's',
			caption: 'transcribed or spoken'
		}
	]);

	const flowStats = $derived.by(() => {
		const q = data.insights.queues;
		const s = data.insights.servers;
		const logs = data.insights.recentLogs;
		const activeJobs = q.queuedJobs + q.runningJobs;
		const logErrors = logs.filter(
			(entry) => entry.severity === 'error' || entry.severity === 'fatal'
		).length;
		const routeParts = [
			s.starting ? `${s.starting} starting` : null,
			s.stopped ? `${s.stopped} stopped` : null,
			s.failed ? `${s.failed} failed` : null
		].filter(Boolean);
		return [
			{
				label: 'Model routes',
				value: `${s.ready}/${s.total}`,
				caption: routeParts.length > 0 ? routeParts.join(' · ') : s.total > 0 ? 'all ready' : 'none configured'
			},
			{
				label: 'Batch queue',
				value: compact(activeJobs),
				caption: `${compact(q.queuedItems)} pending · ${compact(q.completedItems)} done${q.failedItems ? ` · ${compact(q.failedItems)} failed` : ''}`
			},
			{
				label: 'Upload pipeline',
				value: `${q.activeRules}/${q.totalRules}`,
				caption: `${q.queuedRuns} queued · ${q.approvedRuns} ok · ${q.flaggedRuns} flagged${q.failedRuns ? ` · ${q.failedRuns} failed` : ''}`
			},
			{
				label: 'Recent logs',
				value: compact(logs.length),
				caption: logErrors > 0 ? `${logErrors} error${logErrors === 1 ? '' : 's'} in last 7d` : 'no errors in last 7d'
			}
		];
	});

	let refreshing = $state(false);
	async function refreshInsights() {
		refreshing = true;
		try {
			await invalidateAll();
		} finally {
			refreshing = false;
		}
	}
</script>

<svelte:head>
	<title>AI · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.ai"
		title="AI"
		description="Run models on your own nodes or call your providers through one OpenAI-compatible gateway, with keys, limits and usage per project."
	>
		{#if area.enabled && area.can.read}
			<Button variant="outline" href={resolve('/(dashboard)/ai/playground')}>
				<FlaskConicalIcon />
				Playground
			</Button>
			{#if area.can.keys}
				<Button href={`${resolve('/(dashboard)/ai/keys')}?new=1`}>
					<KeyRoundIcon />
					New key
				</Button>
			{/if}
		{/if}
	</PageHeader>

	<AiGate {area}>
		<section class="space-y-2">
			<h2 class="text-sm font-medium">Connect</h2>
			<GatewayUrl url={area.gatewayBaseUrl} class="max-w-2xl" />
			<p class="text-xs text-muted-foreground">
				Works with the OpenAI SDKs as-is: set the base URL and use a <code class="font-mono"
					>yoal_ai_</code
				> key as the API key. Apps on Yoal can attach AI to their project and receive both as environment
				variables.
			</p>
		</section>

		{#if !setupDone}
			<Card.Root class="gap-0 py-0">
				<Card.Header class="border-b py-4">
					<Card.Title>Get started</Card.Title>
					<Card.Description>Three steps to your first request.</Card.Description>
				</Card.Header>
				<Card.Content class="grid gap-px bg-border p-0 sm:grid-cols-3">
					{#each steps as step, index (step.title)}
						<div class="flex flex-col gap-2 bg-card p-4">
							<div class="flex items-center gap-2 text-sm font-medium">
								{#if step.done}
									<CircleCheckIcon class="size-4 text-success" />
								{:else}
									<CircleIcon class="size-4 text-muted-foreground" />
								{/if}
								<span class={step.done ? 'text-muted-foreground line-through' : ''}>
									{index + 1}. {step.title}
								</span>
							</div>
							<p class="text-xs text-muted-foreground">{step.body}</p>
							{#if !step.done}
								<Button variant="link" size="sm" class="h-auto self-start p-0" href={step.href}>
									{step.cta}
									<ArrowRightIcon />
								</Button>
							{/if}
						</div>
					{/each}
				</Card.Content>
			</Card.Root>
		{/if}

		<section class="space-y-2">
			<div class="flex items-baseline justify-between">
				<h2 class="text-sm font-medium">Last 30 days</h2>
				<a
					class="text-xs text-muted-foreground hover:text-foreground"
					href={resolve('/(dashboard)/ai/usage')}>Usage details →</a
				>
			</div>
			<StatStrip {stats} label="Gateway usage, last 30 days" />
		</section>

		<section class="space-y-2">
			<div class="flex items-baseline justify-between">
				<h2 class="text-sm font-medium">Data flows & queues</h2>
				<div class="flex items-center gap-3 text-xs text-muted-foreground">
					<a class="hover:text-foreground" href={resolve('/(dashboard)/ai/automation')}
						>Queues & automation →</a
					>
					<a class="hover:text-foreground" href={resolve('/(dashboard)/ai/logs')}>Logs →</a>
				</div>
			</div>
			<StatStrip stats={flowStats} label="AI queues, pipelines and route readiness" />
		</section>

		<div class="grid gap-6 lg:grid-cols-2">
			<Panel title="Your servers" icon={BotIcon} count={data.servers.length} flush>
				{#snippet actions()}
					<Button variant="ghost" size="sm" href={resolve('/(dashboard)/ai/servers')}>
						View all
						<ArrowRightIcon />
					</Button>
				{/snippet}
				{#if data.servers.length === 0}
					<div class="px-4 pb-4">
						<EmptyState
							compact
							icon={BotIcon}
							title="No servers yet"
							description={data.enabledModels > 0
								? 'Start a model on one of your nodes. Weights are fetched and checked by Yoal; the container gets no internet access.'
								: 'An operator enables models in the catalogue first; then you can start one here.'}
						>
							{#if area.can.createServer && data.enabledModels > 0}
								<Button size="sm" href={`${resolve('/(dashboard)/ai/servers')}?new=1`}
									>New server</Button
								>
							{/if}
						</EmptyState>
					</div>
				{:else}
					<ul class="divide-y">
						{#each data.servers.slice(0, 6) as server (server.id)}
							<li>
								<a
									href={resolve('/(dashboard)/ai/servers/[name]', { name: server.name })}
									class="flex items-center gap-3 px-4 py-3 hover:bg-muted/50"
								>
									<div class="min-w-0 flex-1">
										<p class="truncate font-mono text-sm font-medium">{server.name}</p>
										<p class="truncate text-xs text-muted-foreground">
											{server.modelName} · {server.tasks.map(taskLabel).join(', ')} · {engineLabel(
												server.engine
											)}
										</p>
									</div>
									<StatusBadge status={server.status} tone={aiStatusTone(server.status)} />
								</a>
							</li>
						{/each}
					</ul>
				{/if}
			</Panel>

			<Panel
				title="Shared models"
				icon={GlobeIcon}
				description="Run by the platform; any key in this organisation can call them."
				flush
			>
				{#if data.shared.length === 0}
					<p class="px-4 pb-4 text-sm text-muted-foreground">
						The platform offers no shared models yet.
					</p>
				{:else}
					<SharedModels shared={data.shared} canToggle={area.can.catalogue} />
				{/if}
			</Panel>
		</div>

		<RecentAiLogs
			logs={data.insights.recentLogs}
			canRead={data.insights.canReadLogs}
			onRefresh={refreshInsights}
			{refreshing}
		/>
	</AiGate>
</div>
