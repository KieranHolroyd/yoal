<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import CheckIcon from '@lucide/svelte/icons/check';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import PageHeader from '../_lib/PageHeader.svelte';
	import { formatBytes } from '../_lib/format.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const result = $derived(form as { ok?: boolean; message?: string } | null);
	const readyModels = $derived(data.models.filter((m) => m.status === 'ready'));
</script>

<div class="space-y-6">
	<PageHeader
		title="AI"
		description="Managed CPU model servers with agent-verified weights, zero container egress and private direct access."
	/>

	{#if !data.enabled}
		<Notice tone="warning" title="AI is disabled">
			Set <code>YOAL_FEATURE_AI=1</code> to enable AI model servers on this install.
		</Notice>
	{:else if data.denied}
		<Notice tone="warning" title="Access required">
			You do not have permission to view AI models and servers in this organisation.
		</Notice>
	{:else}
		{#if result?.message}
			<Notice tone={result.ok ? 'info' : 'danger'} title={result.ok ? 'Updated' : 'Error'}>
				{result.message}
			</Notice>
		{/if}

		<Tabs.Root
			value={data.tab}
			onValueChange={(value) => goto(value === 'models' ? '/ai?tab=models' : '/ai', { replaceState: true })}
		>
			<Tabs.List>
				<Tabs.Trigger value="servers">Servers ({data.servers.length})</Tabs.Trigger>
				<Tabs.Trigger value="models">Models &amp; Catalogue ({data.models.length}/{data.catalogue.length})</Tabs.Trigger>
			</Tabs.List>

			<Tabs.Content value="servers" class="space-y-6 pt-4">
				{#if data.canCreateServer}
					<Card.Root>
						<Card.Header>
							<Card.Title class="text-base">New model server</Card.Title>
							<Card.Description>
								Launch a dedicated CPU model server. Weights are downloaded by the node agent into a verified read-only cache.
							</Card.Description>
						</Card.Header>
						<Card.Content>
							{#if readyModels.length === 0}
								<p class="text-sm text-muted-foreground">
									No catalogue models are enabled yet. Switch to the <strong>Models &amp; Catalogue</strong> tab to enable one first.
								</p>
							{:else}
								<form method="POST" action="?/createServer" use:enhance class="grid gap-3 md:grid-cols-6">
									<div class="md:col-span-2">
										<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-name">Name</label>
										<Input id="ai-srv-name" name="name" placeholder="nsfw-cpu" required />
									</div>
									<div class="md:col-span-2">
										<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-model">Model</label>
										<select
											id="ai-srv-model"
											name="model"
											class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm"
											required
										>
											{#each readyModels as model (model.id)}
												<option value={model.name}>
													{model.name} ({model.engine}, min {model.profile.minMemoryMb} MB)
												</option>
											{/each}
										</select>
									</div>
									<div>
										<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-mem">RAM (MB)</label>
										<Input id="ai-srv-mem" name="memoryMb" type="number" min="256" placeholder="auto" />
									</div>
									<div>
										<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-cpu">vCPUs</label>
										<Input id="ai-srv-cpu" name="cpus" type="number" step="0.5" min="0.5" placeholder="auto" />
									</div>
									{#if data.projects.length > 0}
										<div class="md:col-span-3">
											<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-proj">Attach to project (optional)</label>
											<select
												id="ai-srv-proj"
												name="project"
												class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm"
											>
												<option value="">None</option>
												{#each data.projects as project (project.slug)}
													<option value={project.slug}>{project.name} ({project.slug})</option>
												{/each}
											</select>
										</div>
										<div class="md:col-span-2">
											<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-prefix">Env prefix (optional)</label>
											<Input id="ai-srv-prefix" name="envPrefix" placeholder="YOAL_AI_NSFW" />
										</div>
									{/if}
									<div class="flex items-end md:col-span-1">
										<Button type="submit" class="w-full">Create</Button>
									</div>
								</form>
							{/if}
						</Card.Content>
					</Card.Root>
				{/if}

				{#if data.servers.length === 0}
					<Card.Root>
						<Card.Content class="flex flex-col items-center justify-center py-12 text-center">
							<SparklesIcon class="mb-3 size-8 text-muted-foreground" />
							<p class="text-sm font-medium">No AI model servers yet</p>
							<p class="mt-1 text-xs text-muted-foreground">
								Enable a model from the catalogue and create a dedicated CPU server to get started.
							</p>
						</Card.Content>
					</Card.Root>
				{:else}
					<div class="grid gap-4">
						{#each data.servers as server (server.id)}
							<Card.Root>
								<Card.Header class="flex flex-row items-center justify-between space-y-0">
									<div>
										<Card.Title class="flex items-center gap-2 text-base">
											<span>{server.name}</span>
											<Badge variant={server.status === 'ready' ? 'default' : 'secondary'}>{server.status}</Badge>
											<Badge variant="outline">{server.engine}</Badge>
										</Card.Title>
										<Card.Description>
											Model <code>{server.modelName}</code> · {server.memoryMb} MB RAM · {server.cpus} vCPU
											{#if server.hostPort}· loopback <code>127.0.0.1:{server.hostPort}</code>{/if}
										</Card.Description>
									</div>
									<div class="flex items-center gap-2">
										{#if data.canUpdateServer}
											<form method="POST" action="?/restartServer" use:enhance>
												<input type="hidden" name="name" value={server.name} />
												<Button type="submit" variant="outline" size="sm">
													<RotateCcwIcon class="mr-1.5 size-3.5" /> Restart
												</Button>
											</form>
										{/if}
										{#if data.canDeleteServer}
											<form method="POST" action="?/deleteServer" use:enhance>
												<input type="hidden" name="name" value={server.name} />
												<Button type="submit" variant="destructive" size="sm">
													<Trash2Icon class="mr-1.5 size-3.5" /> Delete
												</Button>
											</form>
										{/if}
									</div>
								</Card.Header>
								<Card.Content class="space-y-3 text-xs">
									<div class="flex flex-wrap gap-1.5">
										{#each server.tasks as task (task)}
											<Badge variant="secondary">{task}</Badge>
										{/each}
										{#if server.attachments.length > 0}
											{#each server.attachments as att (att.projectId)}
												<Badge variant="outline">
													Attached: {att.projectSlug} ({att.envPrefix}_URL)
												</Badge>
											{/each}
										{/if}
									</div>
								</Card.Content>
							</Card.Root>
						{/each}
					</div>
				{/if}
			</Tabs.Content>

			<Tabs.Content value="models" class="space-y-4 pt-4">
				<div class="grid gap-4 md:grid-cols-2">
					{#each data.catalogue as entry (entry.id)}
						<Card.Root>
							<Card.Header>
								<div class="flex items-start justify-between gap-2">
									<div>
										<Card.Title class="text-base">{entry.displayName}</Card.Title>
										<Card.Description class="mt-1">{entry.description}</Card.Description>
									</div>
									{#if entry.enabled}
										<Badge variant="default" class="shrink-0">
											<CheckIcon class="mr-1 size-3" /> Enabled
										</Badge>
									{:else if data.canManageCatalogue}
										<form method="POST" action="?/enableModel" use:enhance>
											<input type="hidden" name="id" value={entry.id} />
											<Button type="submit" size="sm" variant="outline">Enable</Button>
										</form>
									{:else}
										<Badge variant="secondary">Disabled</Badge>
									{/if}
								</div>
							</Card.Header>
							<Card.Content class="space-y-2 text-xs text-muted-foreground">
								<div class="flex flex-wrap gap-1.5">
									<Badge variant="outline">{entry.engine}</Badge>
									<Badge variant="outline">{entry.format}</Badge>
									<Badge variant="secondary">{entry.licence.spdx ?? entry.licence.custom ?? 'custom'}</Badge>
									{#each entry.tasks as task (task)}
										<Badge variant="secondary">{task}</Badge>
									{/each}
								</div>
								<div>
									Weights: <strong>{formatBytes(entry.bytes)}</strong> · Min RAM:
									<strong>{entry.profile.minMemoryMb} MB</strong> · Model name: <code>{entry.name}</code>
								</div>
								{#if entry.benchmarkNote}
									<div class="text-foreground/80">{entry.benchmarkNote}</div>
								{/if}
							</Card.Content>
						</Card.Root>
					{/each}
				</div>
			</Tabs.Content>
		</Tabs.Root>
	{/if}
</div>
