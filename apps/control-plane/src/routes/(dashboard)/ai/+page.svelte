<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import CheckIcon from '@lucide/svelte/icons/check';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import DownloadIcon from '@lucide/svelte/icons/download';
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
	const result = $derived(form as { ok?: boolean; message?: string; mintedKey?: string } | null);
	const readyModels = $derived(data.models.filter((m) => m.status === 'ready'));
	let selectedPlayModel = $state('yoal/nsfw');
	let playPrompt = $state('Explain read-only containers in one sentence.');

	const curlSnippet = $derived(
		selectedPlayModel.includes('nsfw')
			? `curl ${data.gatewayBaseUrl}/moderations \\\n  -H "Authorization: Bearer $YOAL_AI_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${selectedPlayModel}","input":[{"type":"image_url","image_url":{"url":"https://example.com/photo.jpg"}}]}'`
			: `curl ${data.gatewayBaseUrl}/chat/completions \\\n  -H "Authorization: Bearer $YOAL_AI_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${selectedPlayModel}","stream":true,"messages":[{"role":"user","content":${JSON.stringify(playPrompt)}}]}'`
	);

	const sdkSnippet = $derived(
		`import OpenAI from 'openai';\n\nconst client = new OpenAI({\n  baseURL: '${data.gatewayBaseUrl}',\n  apiKey: process.env.YOAL_AI_KEY,\n});\n\nconst res = await client.chat.completions.create({\n  model: '${selectedPlayModel}',\n  messages: [{ role: 'user', content: ${JSON.stringify(playPrompt)} }],\n});\nconsole.log(res.choices[0]?.message.content);`
	);
</script>

<div class="space-y-6">
	<PageHeader
		title="AI"
		description="OpenAI-compatible gateway, managed CPU model servers, keys, usage and shared moderation."
	/>

	{#if !data.enabled}
		<Notice tone="warning" title="AI is disabled">
			Set <code>YOAL_FEATURE_AI=1</code> to enable AI model servers and the gateway.
		</Notice>
	{:else if data.denied}
		<Notice tone="warning" title="Access required">
			You do not have permission to view AI models and servers in this organisation.
		</Notice>
	{:else}
		{#if result?.message}
			<Notice tone={result.ok ? 'info' : 'danger'} title={result.ok ? 'Updated' : 'Error'}>
				{result.message}
				{#if result.mintedKey}
					<div class="mt-2 rounded bg-muted p-2 font-mono text-xs break-all select-all">
						{result.mintedKey}
					</div>
				{/if}
			</Notice>
		{/if}

		<Tabs.Root
			value={data.tab}
			onValueChange={(value) => goto(value === 'servers' ? '/ai' : `/ai?tab=${value}`, { replaceState: true })}
		>
			<Tabs.List>
				<Tabs.Trigger value="servers">Servers ({data.servers.length})</Tabs.Trigger>
				<Tabs.Trigger value="models">Models ({data.models.length}/{data.catalogue.length})</Tabs.Trigger>
				<Tabs.Trigger value="providers">Providers ({data.providers.length})</Tabs.Trigger>
				<Tabs.Trigger value="aliases">Aliases ({data.aliases.length})</Tabs.Trigger>
				<Tabs.Trigger value="policies">Policies ({data.policies.length})</Tabs.Trigger>
				<Tabs.Trigger value="jobs">Jobs &amp; Rules ({data.jobs.length + data.uploadRules.length})</Tabs.Trigger>
				<Tabs.Trigger value="keys">Keys ({data.keys.filter((k) => !k.revokedAt).length})</Tabs.Trigger>
				<Tabs.Trigger value="usage">Usage</Tabs.Trigger>
				<Tabs.Trigger value="playground">Playground</Tabs.Trigger>
			</Tabs.List>

			<!-- SERVERS TAB -->
			<Tabs.Content value="servers" class="space-y-6 pt-4">
				{#if data.shared.length > 0}
					<Card.Root>
						<Card.Header>
							<Card.Title class="text-base">Shared platform models</Card.Title>
							<Card.Description>
								Available through <code>{data.gatewayBaseUrl}</code> with per-org concurrency isolation.
								Nudity classifiers judge adult content only and never detect CSAM.
							</Card.Description>
						</Card.Header>
						<Card.Content class="space-y-2">
							{#each data.shared as item (item.serverId)}
								<div class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
									<div class="space-y-1">
										<div class="flex items-center gap-2 font-medium">
											<code>{item.routeName}</code>
											<Badge variant="outline">{item.engine}</Badge>
											<Badge variant="secondary">idle: {item.idleMode}</Badge>
											<Badge variant={item.enabledForOrg ? 'default' : 'secondary'}>
												{item.enabledForOrg ? 'enabled' : 'disabled'}
											</Badge>
										</div>
										<div class="text-xs text-muted-foreground">
											Tasks: {item.tasks.join(', ')} · Current state: {item.status}
										</div>
									</div>
									{#if data.canManageCatalogue}
										<form method="POST" action="?/toggleShared" use:enhance>
											<input type="hidden" name="serverId" value={item.serverId} />
											<input type="hidden" name="enabled" value={item.enabledForOrg ? '0' : '1'} />
											<Button type="submit" size="sm" variant="outline">
												{item.enabledForOrg ? 'Disable for org' : 'Enable for org'}
											</Button>
										</form>
									{/if}
								</div>
							{/each}
						</Card.Content>
					</Card.Root>
				{/if}

				{#if data.canCreateServer}
					<Card.Root>
						<Card.Header>
							<Card.Title class="text-base">New dedicated model server</Card.Title>
							<Card.Description>
								Weights are downloaded by the node agent into a verified read-only cache; containers have zero egress.
							</Card.Description>
						</Card.Header>
						<Card.Content>
							{#if readyModels.length === 0}
								<p class="text-sm text-muted-foreground">
									No catalogue models are enabled yet. Switch to the <strong>Models</strong> tab to enable one first.
								</p>
							{:else}
								<form method="POST" action="?/createServer" use:enhance class="grid gap-3 md:grid-cols-6">
									<div class="md:col-span-2">
										<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-name">Name</label>
										<Input id="ai-srv-name" name="name" placeholder="ocr-cpu" required />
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
										<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-idle">Idle mode</label>
										<select
											id="ai-srv-idle"
											name="idleMode"
											class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm"
										>
											<option value="stop">stop (scale to zero)</option>
											<option value="always">always on</option>
										</select>
									</div>
									{#if data.projects.length > 0}
										<div class="md:col-span-3">
											<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-proj">Private direct attach (optional)</label>
											<select
												id="ai-srv-proj"
												name="project"
												class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm"
											>
												<option value="">None (use gateway)</option>
												{#each data.projects as project (project.slug)}
													<option value={project.slug}>{project.name} ({project.slug})</option>
												{/each}
											</select>
										</div>
										<div class="md:col-span-2">
											<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-srv-prefix">Env prefix (optional)</label>
											<Input id="ai-srv-prefix" name="envPrefix" placeholder="YOAL_AI_OCR" />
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
						<Card.Content class="flex flex-col items-center justify-center py-10 text-center">
							<SparklesIcon class="mb-2 size-7 text-muted-foreground" />
							<p class="text-sm font-medium">No dedicated AI servers yet</p>
							<p class="mt-1 text-xs text-muted-foreground">
								You can call shared models through the gateway or launch a dedicated CPU server above.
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
											<Badge variant="secondary">idle: {server.idle.mode}</Badge>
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
										{#if server.tasks.includes('chat')}
											<Button
												href={`/settings/assistant?provider=yoal&model=${encodeURIComponent(server.name)}`}
												size="sm"
												variant="outline"
											>
												Use with Assistant
											</Button>
										{/if}
										{#if data.canExposeServer}
											<form method="POST" action="?/exposeServer" use:enhance>
												<input type="hidden" name="name" value={server.name} />
												<input type="hidden" name="public" value={server.direct.public ? '0' : '1'} />
												<Button type="submit" size="sm" variant="outline">
													{server.direct.public ? 'Hide public URL' : 'Expose public URL'}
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
								<Card.Content class="flex flex-wrap gap-1.5 text-xs">
									{#each server.tasks as task (task)}
										<Badge variant="secondary">{task}</Badge>
									{/each}
									{#each server.attachments as att (att.projectId)}
										<Badge variant="outline">Direct: {att.projectSlug} ({att.envPrefix}_URL)</Badge>
									{/each}
								</Card.Content>
							</Card.Root>
						{/each}
					</div>
				{/if}
			</Tabs.Content>

			<!-- MODELS TAB -->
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

			<!-- KEYS TAB -->
			<Tabs.Content value="keys" class="space-y-6 pt-4">
				{#if data.canManageKeys}
					<Card.Root>
						<Card.Header>
							<Card.Title class="text-base">New AI key (<code>yoal_ai_…</code>)</Card.Title>
							<Card.Description>
								Scoped strictly to <code>ai:invoke</code> on the gateway (<code>{data.gatewayBaseUrl}</code>). A leaked AI key cannot touch deployments, databases or secrets.
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<form method="POST" action="?/createKey" use:enhance class="grid gap-3 md:grid-cols-6">
								<div class="md:col-span-2">
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-key-name">Name</label>
									<Input id="ai-key-name" name="name" placeholder="production-app" required />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-key-models">Models</label>
									<Input id="ai-key-models" name="models" value="*" placeholder="*, yoal/nsfw" />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-key-rpm">RPM</label>
									<Input id="ai-key-rpm" name="rpm" type="number" value="60" min="1" />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ai-key-budget">Daily tokens</label>
									<Input id="ai-key-budget" name="dailyTokenBudget" type="number" placeholder="unlimited" />
								</div>
								<div class="flex items-end">
									<Button type="submit" class="w-full">
										<KeyRoundIcon class="mr-1.5 size-3.5" /> Create key
									</Button>
								</div>
							</form>
						</Card.Content>
					</Card.Root>
				{/if}

				<Card.Root>
					<Card.Header>
						<Card.Title class="text-base">Issued AI keys</Card.Title>
					</Card.Header>
					<Card.Content>
						{#if data.keys.length === 0}
							<p class="text-sm text-muted-foreground">No AI keys minted yet.</p>
						{:else}
							<div class="space-y-2">
								{#each data.keys as key (key.id)}
									<div class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-xs">
										<div class="space-y-1">
											<div class="flex items-center gap-2 text-sm font-medium">
												<span>{key.name}</span>
												<code>{key.start}…</code>
												{#if key.revokedAt}
													<Badge variant="destructive">revoked</Badge>
												{:else}
													<Badge variant="default">active</Badge>
												{/if}
											</div>
											<div class="text-muted-foreground">
												Models: <code>{key.models.join(', ')}</code> · {key.limits.rpm} RPM · {key.limits.tpm.toLocaleString()} TPM
												{#if key.limits.dailyTokenBudget}· {key.limits.dailyTokenBudget.toLocaleString()} tok/day{/if}
											</div>
										</div>
										{#if !key.revokedAt && data.canManageKeys}
											<form method="POST" action="?/revokeKey" use:enhance>
												<input type="hidden" name="id" value={key.id} />
												<Button type="submit" size="sm" variant="destructive">Revoke</Button>
											</form>
										{/if}
									</div>
								{/each}
							</div>
						{/if}
					</Card.Content>
				</Card.Root>
			</Tabs.Content>

			<!-- USAGE TAB -->
			<Tabs.Content value="usage" class="space-y-6 pt-4">
				{#if data.usage}
					<div class="flex items-center justify-between">
						<p class="text-sm text-muted-foreground">Last 30 days across all gateway keys and routes.</p>
						<Button href="/api/v1/ai/usage?format=csv" variant="outline" size="sm">
							<DownloadIcon class="mr-1.5 size-3.5" /> Export CSV
						</Button>
					</div>

					<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
						<Card.Root>
							<Card.Header class="pb-2"><Card.Description>Requests</Card.Description></Card.Header>
							<Card.Content class="text-2xl font-semibold">{data.usage.totals.requests.toLocaleString()}</Card.Content>
						</Card.Root>
						<Card.Root>
							<Card.Header class="pb-2"><Card.Description>Tokens (in / out)</Card.Description></Card.Header>
							<Card.Content class="text-2xl font-semibold">
								{(data.usage.totals.inputTokens + data.usage.totals.outputTokens).toLocaleString()}
							</Card.Content>
						</Card.Root>
						<Card.Root>
							<Card.Header class="pb-2"><Card.Description>Images / Pages</Card.Description></Card.Header>
							<Card.Content class="text-2xl font-semibold">
								{data.usage.totals.images.toLocaleString()} / {data.usage.totals.pages.toLocaleString()}
							</Card.Content>
						</Card.Root>
						<Card.Root>
							<Card.Header class="pb-2"><Card.Description>Audio seconds</Card.Description></Card.Header>
							<Card.Content class="text-2xl font-semibold">{data.usage.totals.audioSeconds}</Card.Content>
						</Card.Root>
					</div>

					<Card.Root>
						<Card.Header><Card.Title class="text-base">Hourly breakdown</Card.Title></Card.Header>
						<Card.Content>
							{#if data.usage.rows.length === 0}
								<p class="text-sm text-muted-foreground">No gateway usage recorded yet.</p>
							{:else}
								<div class="overflow-x-auto">
									<table class="w-full text-left text-xs">
										<thead class="border-b text-muted-foreground">
											<tr>
												<th class="py-2 pr-3">Hour (UTC)</th>
												<th class="py-2 pr-3">Route</th>
												<th class="py-2 pr-3">Task</th>
												<th class="py-2 pr-3">Reqs</th>
												<th class="py-2 pr-3">In/Out Tokens</th>
												<th class="py-2 pr-3">Images/Pages</th>
												<th class="py-2">Avg ms</th>
											</tr>
										</thead>
										<tbody>
											{#each data.usage.rows.slice(0, 50) as row (`${row.hour}-${row.route}-${row.keyId ?? ''}`)}
												<tr class="border-b">
													<td class="py-2 pr-3 font-mono">{new Date(row.hour).toISOString().slice(0, 16)}</td>
													<td class="py-2 pr-3 font-mono">{row.route}</td>
													<td class="py-2 pr-3">{row.task}</td>
													<td class="py-2 pr-3">{row.requests}</td>
													<td class="py-2 pr-3">{row.inputTokens}/{row.outputTokens}</td>
													<td class="py-2 pr-3">{row.images}/{row.pages}</td>
													<td class="py-2">{row.avgLatencyMs}</td>
												</tr>
											{/each}
										</tbody>
									</table>
								</div>
							{/if}
						</Card.Content>
					</Card.Root>
				{/if}
			</Tabs.Content>

			<!-- PROVIDERS TAB (BYOK, AI30) -->
			<Tabs.Content value="providers" class="space-y-6 pt-4">
				{#if data.canManageProviders}
					<Card.Root>
						<Card.Header>
							<Card.Title class="text-base">Connect external AI provider (BYOK)</Card.Title>
							<Card.Description>
								Route OpenAI, OpenRouter, Groq, Together, Mistral or Anthropic behind your Yoal AI keys, limits, aliases and usage ledger. API keys are sealed at rest and decrypted only inside the ingress gateway.
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<form method="POST" action="?/createProvider" use:enhance class="grid gap-3 md:grid-cols-6">
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="prov-name">Name</label>
									<Input id="prov-name" name="name" placeholder="anthropic" required />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="prov-kind">Adapter</label>
									<select
										id="prov-kind"
										name="kind"
										class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm"
									>
										<option value="openai-compatible">openai-compatible</option>
										<option value="anthropic">anthropic</option>
									</select>
								</div>
								<div class="md:col-span-2">
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="prov-url">Base URL (optional)</label>
									<Input id="prov-url" name="baseUrl" placeholder="https://api.openai.com/v1 or https://api.anthropic.com" />
								</div>
								<div class="md:col-span-2">
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="prov-key">API key (write-only)</label>
									<Input id="prov-key" name="apiKey" type="password" placeholder="sk-…" required />
								</div>
								<div class="md:col-span-5">
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="prov-models">Allowed model IDs (comma-separated, blank = any)</label>
									<Input id="prov-models" name="models" placeholder="claude-sonnet-4-20250514, claude-3-5-haiku-20241022" />
								</div>
								<div class="flex items-end">
									<Button type="submit" class="w-full">Add provider</Button>
								</div>
							</form>
						</Card.Content>
					</Card.Root>
				{/if}

				<Card.Root>
					<Card.Header>
						<Card.Title class="text-base">Connected providers</Card.Title>
					</Card.Header>
					<Card.Content class="space-y-2">
						{#if data.providers.length === 0}
							<p class="text-sm text-muted-foreground">No external providers connected yet.</p>
						{:else}
							{#each data.providers as prov (prov.id)}
								<div class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
									<div class="space-y-1">
										<div class="flex items-center gap-2 font-medium">
											<code>{prov.name}</code>
											<Badge variant="outline">{prov.kind}</Badge>
											<Badge variant={prov.enabled ? 'default' : 'secondary'}>
												{prov.enabled ? 'enabled' : 'disabled'}
											</Badge>
										</div>
										<div class="text-xs text-muted-foreground">
											Route prefix: <code>{prov.routePrefix}&lt;model&gt;</code> · Upstream: <code>{prov.baseUrl}</code>
											{#if prov.models.length > 0}
												· Allowlist: {prov.models.join(', ')}
											{/if}
										</div>
									</div>
									{#if data.canManageProviders}
										<form method="POST" action="?/deleteProvider" use:enhance>
											<input type="hidden" name="id" value={prov.id} />
											<Button type="submit" size="sm" variant="destructive">
												<Trash2Icon class="mr-1 h-3.5 w-3.5" />Remove
											</Button>
										</form>
									{/if}
								</div>
							{/each}
						{/if}
					</Card.Content>
				</Card.Root>
			</Tabs.Content>

			<!-- ALIASES TAB (AI14) -->
			<Tabs.Content value="aliases" class="space-y-6 pt-4">
				{#if data.canManageAliases}
					<Card.Root>
						<Card.Header>
							<Card.Title class="text-base">Create routing alias</Card.Title>
							<Card.Description>
								Point one stable model name (e.g. <code>chat-default</code>) at an ordered list of local servers and BYOK provider routes with automatic fallback on failure, rate-limit or timeout.
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<form method="POST" action="?/createAlias" use:enhance class="grid gap-3 md:grid-cols-6">
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="alias-name">Alias name</label>
									<Input id="alias-name" name="name" placeholder="chat-default" required />
								</div>
								<div class="md:col-span-3">
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="alias-targets">Ordered targets (comma-separated)</label>
									<Input id="alias-targets" name="targets" placeholder="qwen3-4b, anthropic/claude-sonnet-4-20250514" required />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="alias-timeout">Timeout (ms)</label>
									<Input id="alias-timeout" name="timeoutMs" type="number" placeholder="30000" />
								</div>
								<div class="flex items-end">
									<Button type="submit" class="w-full">Create alias</Button>
								</div>
							</form>
						</Card.Content>
					</Card.Root>
				{/if}

				<Card.Root>
					<Card.Header>
						<Card.Title class="text-base">Configured aliases</Card.Title>
					</Card.Header>
					<Card.Content class="space-y-2">
						{#if data.aliases.length === 0}
							<p class="text-sm text-muted-foreground">No aliases configured yet.</p>
						{:else}
							{#each data.aliases as alias (alias.id)}
								<div class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
									<div class="space-y-1">
										<div class="flex items-center gap-2 font-medium">
											<code>{alias.name}</code>
											<Badge variant="outline">{alias.targets.length} target{alias.targets.length === 1 ? '' : 's'}</Badge>
										</div>
										<div class="text-xs text-muted-foreground">
											Chain: <code>{alias.targets.map((t) => t.route).join(' → ')}</code>
											· Fallback on: {alias.fallbackOn.join(', ')}
										</div>
									</div>
									{#if data.canManageAliases}
										<form method="POST" action="?/deleteAlias" use:enhance>
											<input type="hidden" name="id" value={alias.id} />
											<Button type="submit" size="sm" variant="destructive">
												<Trash2Icon class="mr-1 h-3.5 w-3.5" />Delete
											</Button>
										</form>
									{/if}
								</div>
							{/each}
						{/if}
					</Card.Content>
				</Card.Root>
			</Tabs.Content>

			<!-- POLICIES TAB (AI17) -->
			<Tabs.Content value="policies" class="space-y-6 pt-4">
				{#if data.canManageAliases}
					<Card.Root>
						<Card.Header>
							<Card.Title class="text-base">Create moderation &amp; logging policy</Card.Title>
							<Card.Description>
								Attach input moderation (<code>block</code> or <code>flag</code>) and request-body logging (off by default) to an org, project or key. Nearest scope wins.
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<form method="POST" action="?/createPolicy" use:enhance class="grid gap-3 md:grid-cols-6">
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="pol-name">Name</label>
									<Input id="pol-name" name="name" placeholder="block-nsfw-uploads" required />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="pol-scope">Scope</label>
									<select id="pol-scope" name="scope" class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm">
										<option value="org">org (default)</option>
										<option value="project">project</option>
										<option value="key">key</option>
									</select>
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="pol-target">Target ID (key/project)</label>
									<Input id="pol-target" name="targetId" placeholder="optional for org" />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="pol-mod">Input moderation</label>
									<select id="pol-mod" name="moderationInput" class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm">
										<option value="off">off</option>
										<option value="flag">flag (header)</option>
										<option value="block">block (400)</option>
									</select>
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="pol-model">Moderation model</label>
									<Input id="pol-model" name="moderationModel" value="yoal/nsfw" />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="pol-log">Logging (opt-in)</label>
									<select id="pol-log" name="logging" class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm">
										<option value="off">off (default)</option>
										<option value="metadata">metadata</option>
										<option value="full">full (bodies)</option>
									</select>
								</div>
								<div class="flex items-end md:col-span-6">
									<Button type="submit">Save policy</Button>
								</div>
							</form>
						</Card.Content>
					</Card.Root>
				{/if}

				<Card.Root>
					<Card.Header>
						<Card.Title class="text-base">Active policies</Card.Title>
					</Card.Header>
					<Card.Content class="space-y-2">
						{#if data.policies.length === 0}
							<p class="text-sm text-muted-foreground">No policies configured. Requests use defaults (moderation off, body logging off).</p>
						{:else}
							{#each data.policies as pol (pol.id)}
								<div class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
									<div class="space-y-1">
										<div class="flex items-center gap-2 font-medium">
											<span>{pol.name}</span>
											<Badge variant="outline">{pol.scope}{pol.targetId ? `:${pol.targetId}` : ''}</Badge>
											<Badge variant={pol.moderation.input === 'block' ? 'default' : 'secondary'}>
												mod: {pol.moderation.input} ({pol.moderation.model})
											</Badge>
											<Badge variant="outline">log: {pol.logging}</Badge>
										</div>
										<div class="text-xs text-muted-foreground">
											Caps: {pol.maxImages} images · {pol.maxPdfPages} PDF pages · threshold {pol.moderation.threshold}
										</div>
									</div>
									{#if data.canManageAliases}
										<form method="POST" action="?/deletePolicy" use:enhance>
											<input type="hidden" name="id" value={pol.id} />
											<Button type="submit" size="sm" variant="destructive">
												<Trash2Icon class="mr-1 h-3.5 w-3.5" />Delete
											</Button>
										</form>
									{/if}
								</div>
							{/each}
						{/if}
					</Card.Content>
				</Card.Root>
			</Tabs.Content>

			<!-- JOBS & UPLOAD RULES TAB (AI23–AI24) -->
			<Tabs.Content value="jobs" class="space-y-6 pt-4">
				{#if data.canManageAliases}
					<Card.Root>
						<Card.Header>
							<Card.Title class="text-base">Storage-event AI upload rule</Card.Title>
							<Card.Description>
								Automatically run <code>moderate</code>, <code>read</code> or <code>detect</code> on bucket uploads, write <code>&lt;key&gt;.yoal-ai.json</code> sidecars, and quarantine flagged objects or promote approved staging uploads.
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<form method="POST" action="?/createUploadRule" use:enhance class="grid gap-3 md:grid-cols-6">
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ur-name">Rule name</label>
									<Input id="ur-name" name="name" placeholder="moderate-avatars" required />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ur-storage">Storage instance</label>
									<Input id="ur-storage" name="storage" placeholder="media-s3" required />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ur-bucket">Bucket</label>
									<Input id="ur-bucket" name="bucket" placeholder="uploads" required />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ur-prefix">Watch prefix</label>
									<Input id="ur-prefix" name="prefix" placeholder="staging/" />
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ur-action">Action</label>
									<select id="ur-action" name="action" class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm">
										<option value="moderate">moderate</option>
										<option value="read">read (OCR)</option>
										<option value="detect">detect</option>
									</select>
								</div>
								<div>
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ur-model">Model</label>
									<Input id="ur-model" name="model" value="yoal/nsfw" />
								</div>
								<div class="md:col-span-2">
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ur-quarantine">Quarantine prefix (flagged)</label>
									<Input id="ur-quarantine" name="quarantinePrefix" placeholder="quarantine/" />
								</div>
								<div class="md:col-span-3">
									<label class="mb-1 block text-xs font-medium text-muted-foreground" for="ur-approve">Approve prefix (promote clean staging objects)</label>
									<Input id="ur-approve" name="approvePrefix" placeholder="public/" />
								</div>
								<div class="flex items-end">
									<Button type="submit" class="w-full">Add rule</Button>
								</div>
							</form>
						</Card.Content>
					</Card.Root>
				{/if}

				<Card.Root>
					<Card.Header>
						<Card.Title class="text-base">Upload rules ({data.uploadRules.length})</Card.Title>
					</Card.Header>
					<Card.Content class="space-y-2">
						{#if data.uploadRules.length === 0}
							<p class="text-sm text-muted-foreground">No storage-event AI rules configured.</p>
						{:else}
							{#each data.uploadRules as rule (rule.id)}
								<div class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
									<div class="space-y-1">
										<div class="flex items-center gap-2 font-medium">
											<code>{rule.name}</code>
											<Badge variant="outline">{rule.action} → {rule.model}</Badge>
											<Badge variant={rule.enabled ? 'default' : 'secondary'}>{rule.enabled ? 'enabled' : 'disabled'}</Badge>
										</div>
										<div class="text-xs text-muted-foreground">
											Bucket: <code>{rule.storageName}/{rule.bucket}/{rule.prefix ?? ''}</code>
											{#if rule.quarantinePrefix} · quarantine → <code>{rule.quarantinePrefix}</code>{/if}
											{#if rule.approvePrefix} · approve → <code>{rule.approvePrefix}</code>{/if}
										</div>
									</div>
									{#if data.canManageAliases}
										<form method="POST" action="?/deleteUploadRule" use:enhance>
											<input type="hidden" name="id" value={rule.id} />
											<Button type="submit" size="sm" variant="destructive">
												<Trash2Icon class="mr-1 h-3.5 w-3.5" />Delete
											</Button>
										</form>
									{/if}
								</div>
							{/each}
						{/if}
					</Card.Content>
				</Card.Root>

				<Card.Root>
					<Card.Header>
						<Card.Title class="text-base">Async batch jobs ({data.jobs.length})</Card.Title>
						<Card.Description>Submit large PDF reads or image batches via <code>POST /api/v1/ai/jobs</code> or <code>yoal ai jobs create</code>.</Card.Description>
					</Card.Header>
					<Card.Content class="space-y-2">
						{#if data.jobs.length === 0}
							<p class="text-sm text-muted-foreground">No async AI jobs submitted yet.</p>
						{:else}
							{#each data.jobs as job (job.id)}
								<div class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
									<div class="space-y-1">
										<div class="flex items-center gap-2 font-medium">
											<code>{job.id}</code>
											<Badge variant="outline">{job.task} · {job.model}</Badge>
											<Badge variant={job.status === 'completed' ? 'default' : 'secondary'}>{job.status}</Badge>
										</div>
										<div class="text-xs text-muted-foreground">
											Progress: {job.completedItems}/{job.totalItems} ok{job.failedItems > 0 ? ` (${job.failedItems} failed)` : ''}
										</div>
									</div>
								</div>
							{/each}
						{/if}
					</Card.Content>
				</Card.Root>
			</Tabs.Content>

			<!-- PLAYGROUND TAB -->
			<Tabs.Content value="playground" class="space-y-4 pt-4">
				<Card.Root>
					<Card.Header>
						<Card.Title class="text-base">Gateway quick-start &amp; snippets</Card.Title>
						<Card.Description>
							Point any OpenAI SDK at <code>{data.gatewayBaseUrl}</code> with a <code>yoal_ai_…</code> key.
						</Card.Description>
					</Card.Header>
					<Card.Content class="space-y-4">
						<div class="grid gap-3 md:grid-cols-2">
							<div>
								<label class="mb-1 block text-xs font-medium text-muted-foreground" for="play-model">Route</label>
								<select
									id="play-model"
									bind:value={selectedPlayModel}
									class="border-input bg-background flex h-9 w-full rounded-md border px-3 py-1 text-sm"
								>
									{#each data.shared as s (s.serverId)}
										<option value={s.routeName}>{s.routeName} (shared · {s.tasks.join(', ')})</option>
									{/each}
									{#each data.servers as srv (srv.id)}
										<option value={srv.name}>{srv.name} (dedicated · {srv.tasks.join(', ')})</option>
									{/each}
									{#each data.aliases as alias (alias.id)}
										<option value={alias.name}>{alias.name} (alias → {alias.targets[0]?.route ?? ''})</option>
									{/each}
								</select>
							</div>
							<div>
								<label class="mb-1 block text-xs font-medium text-muted-foreground" for="play-prompt">Prompt</label>
								<Input id="play-prompt" bind:value={playPrompt} />
							</div>
						</div>

						<div>
							<div class="mb-1 text-xs font-medium text-muted-foreground">curl</div>
							<pre class="overflow-x-auto rounded-md bg-muted p-3 text-xs"><code>{curlSnippet}</code></pre>
						</div>

						<div>
							<div class="mb-1 text-xs font-medium text-muted-foreground">OpenAI JS / TS SDK</div>
							<pre class="overflow-x-auto rounded-md bg-muted p-3 text-xs"><code>{sdkSnippet}</code></pre>
						</div>
					</Card.Content>
				</Card.Root>
			</Tabs.Content>
		</Tabs.Root>
	{/if}
</div>
