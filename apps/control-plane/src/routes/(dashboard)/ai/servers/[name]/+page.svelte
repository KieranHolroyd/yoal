<script lang="ts">
	import { resolve } from '$app/paths';
	import BotIcon from '@lucide/svelte/icons/bot';
	import CableIcon from '@lucide/svelte/icons/cable';
	import GlobeIcon from '@lucide/svelte/icons/globe';
	import MessageSquareIcon from '@lucide/svelte/icons/message-square';
	import PlugIcon from '@lucide/svelte/icons/plug';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import ScrollTextIcon from '@lucide/svelte/icons/scroll-text';
	import Settings2Icon from '@lucide/svelte/icons/settings-2';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import UnplugIcon from '@lucide/svelte/icons/unplug';
	import { aiServerEnvNames } from '@yoal/contracts';
	import DetailList from '#lib/components/yoal/DetailList.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import LogExplorer from '#lib/logs/LogExplorer.svelte';
	import { runAction } from '#lib/actions.js';
	import Panel from '../../../_lib/Panel.svelte';
	import { formatDateTime } from '../../../_lib/format.js';
	import CopyValue from '../../../_lib/service/CopyValue.svelte';
	import DangerZone from '../../../_lib/service/DangerZone.svelte';
	import EnvNames from '../../../_lib/service/EnvNames.svelte';
	import ServiceHeader from '../../../_lib/service/ServiceHeader.svelte';
	import Snippets from '../../_lib/Snippets.svelte';
	import { aiStatusTone, engineLabel, IDLE_LABELS, taskLabel } from '../../_lib/ai.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const area = $derived(data.aiArea);
	const server = $derived(data.server);
	const errors = $derived(
		(form as { fieldErrors?: Record<string, string> } | null)?.fieldErrors ?? {}
	);

	let settingsOpen = $state(false);
	let attachOpen = $state(false);
	let exposing = $state(false);
	let snippetTask = $state('');
	const task = $derived(
		server.tasks.includes(snippetTask as never) ? snippetTask : (server.tasks[0] ?? 'chat')
	);

	const isChat = $derived(server.tasks.includes('chat'));
	const busy = $derived(['pending', 'pulling', 'starting'].includes(server.status));

	function restart() {
		askConfirm({
			title: `Restart ${server.name}?`,
			description:
				'Requests in flight fail and are not retried. Weights stay cached, so it comes back quickly.',
			confirmLabel: 'Restart',
			action: '?/restart'
		});
	}

	function remove() {
		askConfirm({
			title: `Delete ${server.name}?`,
			description:
				'The server stops and is removed. Apps calling it get model_not_found, and attached projects lose their variables on their next deploy.',
			confirmLabel: 'Delete server',
			tone: 'danger',
			typeToConfirm: server.name,
			action: '?/delete'
		});
	}

	function detach(project: string) {
		askConfirm({
			title: `Detach from ${project}?`,
			description:
				'The project loses its direct-access variables on its next deploy. The gateway still works.',
			confirmLabel: 'Detach',
			tone: 'danger',
			action: '?/detach',
			fields: { project }
		});
	}

	async function setPublic(value: boolean) {
		if (value) {
			askConfirm({
				title: 'Expose the engine on a public URL?',
				description:
					'Anyone with an AI key allowed to call this server can reach its native API from the internet. Requests there skip the gateway: no token counting, moderation or logging policies.',
				confirmLabel: 'Expose',
				tone: 'danger',
				action: '?/expose',
				fields: { public: '1' }
			});
			return;
		}
		exposing = true;
		await runAction('?/expose', { public: '0' });
		exposing = false;
	}
</script>

<svelte:head>
	<title>{server.name} · AI servers · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<ServiceHeader icon={BotIcon} title={server.name} target="ai.server">
		{#snippet meta()}
			<StatusBadge status={server.status} tone={aiStatusTone(server.status)} />
			<span>{server.modelName}</span>
			<span aria-hidden="true">·</span>
			<span>{engineLabel(server.engine)} {server.engineVersion}</span>
			{#if server.scope === 'shared'}<Badge variant="outline">Shared</Badge>{/if}
		{/snippet}
		{#if isChat}
			<Button
				variant="outline"
				href={`${resolve('/(dashboard)/settings/assistant')}?provider=yoal&model=${encodeURIComponent(server.name)}`}
			>
				<MessageSquareIcon />
				Use with assistant
			</Button>
		{/if}
		{#if area.can.updateServer}
			<Button variant="outline" onclick={() => (settingsOpen = true)}>
				<Settings2Icon />
				Settings
			</Button>
			<Button variant="outline" onclick={restart}>
				<RotateCcwIcon />
				Restart
			</Button>
		{/if}
	</ServiceHeader>

	{#if server.status === 'failed'}
		<Notice tone="danger" title="The server failed">
			{server.statusReason ??
				(server.scope === 'dedicated'
					? 'Its node reported a failure. The logs below say why; fix that, then restart.'
					: 'Its node reported a failure. A platform admin can read its output in the node’s platform logs.')}
		</Notice>
	{:else if busy}
		<Notice tone="info" title={server.status === 'pulling' ? 'Fetching weights' : 'Starting'}>
			{server.statusReason ? `${server.statusReason}. ` : ''}{server.status === 'pulling'
				? 'The node is downloading and checking the model files. Large models take a few minutes the first time.'
				: 'The engine is loading the model. Requests sent now wait until it is ready.'}
		</Notice>
	{/if}

	<div class="grid gap-6 lg:grid-cols-3">
		<div class="space-y-6 lg:col-span-2">
			<Panel
				title="Call it"
				icon={CableIcon}
				description="Through the gateway with any AI key allowed to use this server. The name is the model."
			>
				{#snippet actions()}
					{#if server.tasks.length > 1}
						<NativeSelect.Root
							bind:value={snippetTask}
							class="h-8 w-40 text-xs"
							aria-label="Example task"
						>
							{#each server.tasks as item (item)}
								<NativeSelect.Option value={item}>{taskLabel(item)}</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
					{/if}
				{/snippet}
				<Snippets
					input={{
						baseUrl: area.gatewayBaseUrl,
						model: server.scope === 'shared' ? `yoal/${server.name}` : server.name,
						task,
						prompt: 'Summarise what a read-only container is in one sentence.'
					}}
				/>
			</Panel>

			{#if server.scope === 'dedicated'}
				<Panel
					title="Direct access"
					icon={PlugIcon}
					description="Attached projects reach the engine's own API privately, without the gateway: native routes, no token counting."
					flush
				>
					{#snippet actions()}
						{#if area.can.updateServer && area.can.attachProjects && data.projects.length > 0}
							<Button variant="outline" size="sm" onclick={() => (attachOpen = true)}>
								<PlugIcon />
								Attach project
							</Button>
						{/if}
					{/snippet}
					{#if server.attachments.length === 0}
						<p class="px-4 py-4 text-sm text-muted-foreground">No projects attached.</p>
					{:else}
						<ul class="divide-y">
							{#each server.attachments as attachment (attachment.projectId)}
								{@const names = aiServerEnvNames(attachment.envPrefix)}
								<li class="flex flex-wrap items-center gap-3 px-4 py-3">
									<a
										href={resolve('/(dashboard)/projects/[slug]', { slug: attachment.projectSlug })}
										class="font-mono text-sm font-medium hover:underline"
										>{attachment.projectSlug}</a
									>
									<div class="min-w-0 flex-1">
										<EnvNames names={[names.url, names.host, names.port, names.model]} />
									</div>
									{#if area.can.updateServer}
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={`Detach ${attachment.projectSlug}`}
											onclick={() => detach(attachment.projectSlug)}
										>
											<UnplugIcon />
										</Button>
									{/if}
								</li>
							{/each}
						</ul>
					{/if}
					{#snippet footer()}
						<div class="flex w-full flex-wrap items-center justify-between gap-3">
							<div class="flex items-center gap-2">
								<GlobeIcon class="size-3.5" />
								{#if server.direct.public && server.direct.host}
									Public: <code class="font-mono text-foreground">https://{server.direct.host}</code
									>
								{:else}
									No public URL
								{/if}
							</div>
							{#if area.can.exposeServer}
								<label class="flex items-center gap-2 text-xs">
									Public URL
									<Switch
										checked={server.direct.public}
										disabled={exposing}
										onCheckedChange={setPublic}
										aria-label="Public URL"
									/>
								</label>
							{/if}
						</div>
					{/snippet}
				</Panel>
			{/if}
		</div>

		<Panel title="Details">
			<DetailList>
				<dt>Serves</dt>
				<dd>
					<span class="flex flex-wrap justify-end gap-1">
						{#each server.tasks as item (item)}<Badge variant="secondary">{taskLabel(item)}</Badge
							>{/each}
					</span>
				</dd>
				<dt>Model</dt>
				<dd class="font-mono text-xs">{server.modelName}</dd>
				<dt>Engine</dt>
				<dd>
					{engineLabel(server.engine)}
					<span class="font-mono text-xs text-muted-foreground">{server.engineVersion}</span>
				</dd>
				<dt>Resources</dt>
				<dd class="font-mono text-xs">{server.memoryMb} MB · {server.cpus} vCPU</dd>
				<dt>When idle</dt>
				<dd>
					{IDLE_LABELS[server.idle.mode] ?? server.idle.mode}
					{#if server.idle.mode === 'stop'}
						<span class="text-xs text-muted-foreground"
							>after {Math.round(server.idle.afterSeconds / 60)} min</span
						>
					{/if}
				</dd>
				<dt>Concurrency</dt>
				<dd class="font-mono text-xs">{server.limits.maxConcurrency} at once</dd>
				{#if server.hostPort}
					<dt>Node port</dt>
					<dd><CopyValue value={`127.0.0.1:${server.hostPort}`} label="node port" /></dd>
				{/if}
				<dt>Protocol</dt>
				<dd class="font-mono text-xs">{server.protocol}</dd>
				<dt>Created</dt>
				<dd class="text-xs">{formatDateTime(server.createdAt)}</dd>
			</DetailList>
		</Panel>
	</div>

	{#if server.scope === 'dedicated'}
		<Panel
			title="Logs"
			icon={ScrollTextIcon}
			description="The engine's output, why the node could not start it, and the gateway's failed requests to it."
		>
			<LogExplorer
				scopes={[{ kind: 'ai', id: server.id }]}
				locked
				lockedLabel={server.name}
				urlPrefix="log_"
				order="oldest-first"
				defaultLive
				defaultTime={{ kind: 'relative', value: '24h' }}
				facets={false}
				modes={false}
				defaultColumns={['time', 'level', 'stream']}
				filename="ai-{server.name}"
				canRead={data.canReadLogs}
				emptyHint="Nothing yet. The node ships the engine's output every couple of seconds once the server starts; failed gateway requests to it show up here too."
			/>
		</Panel>
	{/if}

	{#if area.can.deleteServer}
		<DangerZone>
			{#snippet description()}Deleting stops the server and removes it. Cached weights are cleaned
				up once no other server uses them.{/snippet}
			<Button variant="destructive" onclick={remove}>
				<Trash2Icon />
				Delete server
			</Button>
		</DangerZone>
	{/if}
</div>

{#if area.can.updateServer}
	<FormDialog
		bind:open={settingsOpen}
		icon={Settings2Icon}
		title="Server settings"
		description="Resource changes restart the server; idle and concurrency changes apply on the next reconcile."
		action="?/update"
		submitLabel="Save"
	>
		<Field.Group>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field data-invalid={errors.memoryMb ? true : undefined}>
					<Field.Label for="srv-memory">Memory</Field.Label>
					<InputGroup.Root>
						<InputGroup.Input
							id="srv-memory"
							name="memoryMb"
							type="number"
							min={256}
							value={String(server.memoryMb)}
							class="font-mono text-sm"
						/>
						<InputGroup.Addon align="inline-end"
							><InputGroup.Text class="font-mono text-xs">MB</InputGroup.Text></InputGroup.Addon
						>
					</InputGroup.Root>
				</Field.Field>
				<Field.Field>
					<Field.Label for="srv-cpus">CPUs</Field.Label>
					<InputGroup.Root>
						<InputGroup.Input
							id="srv-cpus"
							name="cpus"
							type="number"
							min={0.25}
							step={0.25}
							value={String(server.cpus)}
							class="font-mono text-sm"
						/>
						<InputGroup.Addon align="inline-end"
							><InputGroup.Text class="font-mono text-xs">vCPU</InputGroup.Text></InputGroup.Addon
						>
					</InputGroup.Root>
				</Field.Field>
				<Field.Field>
					<Field.Label for="srv-idle">When idle</Field.Label>
					<NativeSelect.Root
						id="srv-idle"
						name="idleMode"
						value={server.idle.mode === 'always' ? 'always' : 'stop'}
						class="w-full"
					>
						<NativeSelect.Option value="stop">Scale to zero</NativeSelect.Option>
						<NativeSelect.Option value="always">Always on</NativeSelect.Option>
					</NativeSelect.Root>
				</Field.Field>
				<Field.Field>
					<Field.Label for="srv-after">Idle after</Field.Label>
					<InputGroup.Root>
						<InputGroup.Input
							id="srv-after"
							name="idleMinutes"
							type="number"
							min={1}
							max={1440}
							value={String(Math.round(server.idle.afterSeconds / 60))}
							class="font-mono text-sm"
						/>
						<InputGroup.Addon align="inline-end"
							><InputGroup.Text class="font-mono text-xs">min</InputGroup.Text></InputGroup.Addon
						>
					</InputGroup.Root>
				</Field.Field>
			</div>
			<Field.Field>
				<Field.Label for="srv-conc">Requests at once</Field.Label>
				<Input
					id="srv-conc"
					name="maxConcurrency"
					type="number"
					min={1}
					max={256}
					value={String(server.limits.maxConcurrency)}
					class="font-mono text-sm"
				/>
				<Field.Description
					>Extra requests queue in the gateway rather than overloading the engine.</Field.Description
				>
			</Field.Field>
		</Field.Group>
	</FormDialog>

	{#if server.scope === 'dedicated' && data.projects.length > 0}
		<FormDialog
			bind:open={attachOpen}
			icon={PlugIcon}
			title="Attach a project"
			description="The project gets the engine's private URL as environment variables on its next deploy."
			action="?/attach"
			submitLabel="Attach"
		>
			<Field.Group>
				<Field.Field>
					<Field.Label for="att-project">Project</Field.Label>
					<NativeSelect.Root id="att-project" name="project" class="w-full" required>
						{#each data.projects as project (project.slug)}
							<NativeSelect.Option value={project.slug}>{project.name}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
				</Field.Field>
				<Field.Field data-invalid={errors.envPrefix ? true : undefined}>
					<Field.Label for="att-prefix">Variable prefix</Field.Label>
					<Input
						id="att-prefix"
						name="envPrefix"
						placeholder="Default from the server name"
						class="font-mono text-sm uppercase"
					/>
					{#if errors.envPrefix}<Field.Error>{errors.envPrefix}</Field.Error>{/if}
				</Field.Field>
			</Field.Group>
		</FormDialog>
	{/if}
{/if}
