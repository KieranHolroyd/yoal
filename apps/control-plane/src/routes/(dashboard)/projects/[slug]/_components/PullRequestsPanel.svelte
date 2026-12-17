<script lang="ts">
	/**
	 * Pull requests (D400–D409): the project's "Preview pull requests" settings and every pull or
	 * merge request it has previewed, with state, preview URL, commit and a manual teardown. All
	 * client-side over the REST API with TanStack Query; the list polls while a preview builds.
	 */
	import type { PullRequestPreviewState, PullRequestPreviewView } from '@yoal/contracts';
	import { createQuery, useQueryClient } from '@tanstack/svelte-query';
	import { toast } from '#lib/inbox/toast.js';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import GitPullRequestIcon from '@lucide/svelte/icons/git-pull-request';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge, type BadgeVariant } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { errorText } from '#lib/query.js';
	import EmptyState from '../../../_lib/EmptyState.svelte';
	import Panel from '../../../_lib/Panel.svelte';
	import { formatDateTime, formatRelative } from '../../../_lib/format.js';
	import ConfirmDialog, { confirmAction } from '../../../dashboards/_lib/ConfirmDialog.svelte';
	import { listPreviews, previewActive, previewKeys, previewSettings, savePreviewSettings, teardownPreview } from './previews-api.js';

	let { slug, can }: { slug: string; can: { manage: boolean } } = $props();

	const queryClient = useQueryClient();
	const invalidate = () => queryClient.invalidateQueries({ queryKey: previewKeys.all(slug) });

	const settings = createQuery(() => ({
		queryKey: previewKeys.settings(slug),
		queryFn: ({ signal }) => previewSettings(slug, signal)
	}));
	const previews = createQuery(() => ({
		queryKey: previewKeys.list(slug),
		queryFn: ({ signal }) => listPreviews(slug, signal),
		refetchInterval: (query) => ((query.state.data ?? []).some((preview) => previewActive(preview.state)) ? 10_000 : 30_000)
	}));

	const STATE: Record<PullRequestPreviewState, { label: string; variant: BadgeVariant }> = {
		queued: { label: 'Queued', variant: 'neutral' },
		building: { label: 'Building', variant: 'info' },
		ready: { label: 'Ready', variant: 'success' },
		failed: { label: 'Failed', variant: 'danger' },
		skipped: { label: 'Skipped', variant: 'neutral' },
		refused: { label: 'Not previewed', variant: 'warning' },
		closed: { label: 'Closed', variant: 'neutral' }
	};
	const PROVIDER: Record<PullRequestPreviewView['provider'], string> = { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea', forgejo: 'Forgejo' };

	// ------------------------------------------------------------------ settings form

	let editing = $state(false);
	let saving = $state(false);
	let form = $state({ enabled: false, watchPaths: '', allowBots: false, allowForks: false, branchDatabases: false, maxBranchDatabases: 3, idleStopSeconds: 900 });

	function startEditing() {
		const current = settings.data;
		if (!current) return;
		form = {
			enabled: current.enabled,
			watchPaths: current.watchPaths.join('\n'),
			allowBots: current.allowBots,
			allowForks: current.allowForks,
			branchDatabases: current.branchDatabases,
			maxBranchDatabases: current.maxBranchDatabases,
			idleStopSeconds: current.idleStopSeconds
		};
		editing = true;
	}

	async function save() {
		saving = true;
		try {
			await savePreviewSettings(slug, {
				enabled: form.enabled,
				watchPaths: form.watchPaths
					.split('\n')
					.map((line) => line.trim())
					.filter(Boolean),
				allowBots: form.allowBots,
				allowForks: form.allowForks,
				branchDatabases: form.branchDatabases,
				maxBranchDatabases: Number(form.maxBranchDatabases),
				idleStopSeconds: Number(form.idleStopSeconds)
			});
			toast.success(form.enabled ? 'Pull request previews are on' : 'Preview settings saved');
			editing = false;
			void invalidate();
		} catch (error) {
			toast.error(errorText(error));
		} finally {
			saving = false;
		}
	}

	function teardown(preview: PullRequestPreviewView) {
		confirmAction({
			title: `Remove the preview of #${preview.number}?`,
			description:
				preview.strategy === 'app'
					? 'Its preview app, deployments and branch databases are deleted now. The next push to the pull request builds it again.'
					: 'Its environment and deployments are deleted now. The next push to the pull request builds it again.',
			confirmLabel: 'Remove preview',
			tone: 'danger',
			run: async () => {
				await teardownPreview(slug, preview.number);
				void invalidate();
				toast.success(`Removed the preview of #${preview.number}`);
			}
		});
	}

	const strategyText = $derived(
		settings.data?.strategy === 'environment'
			? 'Each pull request deploys into its own pr-<n> environment.'
			: settings.data?.strategy === 'app'
				? 'Each pull request runs in its own preview app, so the running app is never replaced.'
				: (settings.data?.unsupportedReason ?? '')
	);
</script>

<ConfirmDialog />

<div class="space-y-6">
	<Panel title="Preview pull requests" icon={SettingsIcon} description={strategyText}>
		{#snippet actions()}
			{#if can.manage && settings.data && !editing && settings.data.strategy !== 'unsupported'}
				<Button size="sm" variant="outline" onclick={startEditing}>Edit</Button>
			{/if}
		{/snippet}
		{#if settings.isPending}
			<Skeleton class="h-16 w-full" />
		{:else if settings.isError}
			<Alert.Root variant="destructive"><Alert.Description>{errorText(settings.error)}</Alert.Description></Alert.Root>
		{:else if settings.data}
			{#if !settings.data.hasGitSource}
				<Alert.Root class="mb-4">
					<Alert.Description>Previews build from the project's git source. Connect a repository under Builds first; its pull requests then arrive through the GitHub App or a GitLab, Gitea or Forgejo connection.</Alert.Description>
				</Alert.Root>
			{/if}
			{#if editing}
				<div class="grid gap-4 md:grid-cols-2">
					<Field.Field orientation="horizontal">
						<Switch id="pr-enabled" bind:checked={form.enabled} />
						<Field.Label for="pr-enabled">Preview pull requests</Field.Label>
					</Field.Field>
					<Field.Field orientation="horizontal">
						<Switch id="pr-forks" bind:checked={form.allowForks} />
						<div>
							<Field.Label for="pr-forks">Build pull requests from forks</Field.Label>
							<Field.Description>Untrusted: no variables, no secrets, never a branch database.</Field.Description>
						</div>
					</Field.Field>
					<Field.Field orientation="horizontal">
						<Switch id="pr-bots" bind:checked={form.allowBots} />
						<Field.Label for="pr-bots">Build bot pull requests (Dependabot, Renovate)</Field.Label>
					</Field.Field>
					{#if settings.data.strategy === 'app'}
						<Field.Field orientation="horizontal">
							<Switch id="pr-dbs" bind:checked={form.branchDatabases} />
							<div>
								<Field.Label for="pr-dbs">Branch databases</Field.Label>
								<Field.Description>Restore each attached database's latest backup or PITR point into the preview.</Field.Description>
							</div>
						</Field.Field>
						<Field.Field>
							<Field.Label for="pr-max-dbs">Branch databases at once</Field.Label>
							<Input id="pr-max-dbs" type="number" min="1" max="20" bind:value={form.maxBranchDatabases} />
						</Field.Field>
						<Field.Field>
							<Field.Label for="pr-idle">Idle stop (seconds, process apps)</Field.Label>
							<Input id="pr-idle" type="number" min="0" max="86400" bind:value={form.idleStopSeconds} />
							<Field.Description>0 keeps previews running. Containers always run.</Field.Description>
						</Field.Field>
					{/if}
					<Field.Field class="md:col-span-2">
						<Field.Label for="pr-paths">Watch paths (optional, one per line)</Field.Label>
						<Textarea id="pr-paths" rows={3} placeholder={'site/**\n!site/**/*.md'} bind:value={form.watchPaths} />
						<Field.Description>A pull request that changes none of these skips the build and keeps its current preview.</Field.Description>
					</Field.Field>
				</div>
				<div class="mt-4 flex justify-end gap-2">
					<Button variant="ghost" onclick={() => (editing = false)} disabled={saving}>Cancel</Button>
					<Button onclick={save} disabled={saving}>{#if saving}<Spinner />{/if}Save</Button>
				</div>
			{:else}
				<dl class="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
					<div class="flex gap-2"><dt class="text-muted-foreground">Previews</dt><dd>{settings.data.enabled ? 'On' : 'Off'}</dd></div>
					<div class="flex gap-2"><dt class="text-muted-foreground">Forks</dt><dd>{settings.data.allowForks ? 'Built (untrusted)' : 'Not built'}</dd></div>
					<div class="flex gap-2"><dt class="text-muted-foreground">Bots</dt><dd>{settings.data.allowBots ? 'Built' : 'Skipped'}</dd></div>
					<div class="flex gap-2">
						<dt class="text-muted-foreground">Watch paths</dt>
						<dd class="truncate font-mono text-xs leading-5">{settings.data.watchPaths.length ? settings.data.watchPaths.join(', ') : 'Every change'}</dd>
					</div>
					{#if settings.data.strategy === 'app'}
						<div class="flex gap-2">
							<dt class="text-muted-foreground">Branch databases</dt>
							<dd>{settings.data.branchDatabases ? `On, up to ${settings.data.maxBranchDatabases}` : 'Off'}</dd>
						</div>
						<div class="flex gap-2">
							<dt class="text-muted-foreground">Idle stop</dt>
							<dd>{settings.data.idleStopSeconds ? `${settings.data.idleStopSeconds}s` : 'Off'}</dd>
						</div>
					{/if}
				</dl>
			{/if}
		{/if}
	</Panel>

	<Panel title="Pull requests" icon={GitPullRequestIcon} count={previews.data?.filter((preview) => preview.state !== 'closed').length} flush description="Every pull or merge request this project has previewed. Closing or merging one removes its preview.">
		{#if previews.isPending}
			<div class="space-y-2 p-4"><Skeleton class="h-8 w-full" /><Skeleton class="h-8 w-full" /></div>
		{:else if previews.isError}
			<div class="p-4"><Alert.Root variant="destructive"><Alert.Description>{errorText(previews.error)}</Alert.Description></Alert.Root></div>
		{:else if (previews.data ?? []).length === 0}
			<EmptyState icon={GitPullRequestIcon} title="No pull requests yet" description="Turn on previews, then open a pull request against the repository to get a preview URL on it." />
		{:else}
			<Table.Root>
				<Table.Header class="bg-muted/45">
					<Table.Row>
						<Table.Head class="pl-4">Pull request</Table.Head>
						<Table.Head>State</Table.Head>
						<Table.Head class="hidden md:table-cell">Preview</Table.Head>
						<Table.Head class="hidden lg:table-cell">Commit</Table.Head>
						<Table.Head class="hidden md:table-cell">Updated</Table.Head>
						<Table.Head class="w-0 pr-4"><span class="sr-only">Actions</span></Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each previews.data ?? [] as preview (preview.id)}
						<Table.Row>
							<Table.Cell class="max-w-xs pl-4">
								<div class="flex items-center gap-1 font-medium">
									{#if preview.pullRequestUrl}
										<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- external forge link -->
										<a class="hover:underline" href={preview.pullRequestUrl} target="_blank" rel="noreferrer">#{preview.number}</a>
									{:else}
										#{preview.number}
									{/if}
									<span class="truncate">{preview.title ?? ''}</span>
								</div>
								<div class="text-muted-foreground text-xs">
									{PROVIDER[preview.provider]} · {preview.headRef ?? 'head'} → {preview.baseRef ?? 'base'}{preview.author ? ` · ${preview.author}` : ''}{preview.trusted ? '' : ' · fork'}
								</div>
							</Table.Cell>
							<Table.Cell>
								<Badge variant={STATE[preview.state].variant}>
									{#if previewActive(preview.state)}<Spinner class="size-3" />{/if}
									{STATE[preview.state].label}
								</Badge>
								{#if preview.message}
									<div class="text-muted-foreground mt-1 max-w-56 text-xs" title={preview.message}>{preview.message}</div>
								{/if}
							</Table.Cell>
							<Table.Cell class="hidden max-w-xs md:table-cell">
								{#if preview.previewUrl}
									<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- preview host -->
									<a class="inline-flex items-center gap-1 truncate text-sm hover:underline" href={preview.previewUrl} target="_blank" rel="noreferrer">
										{preview.previewUrl.replace(/^https?:\/\//, '')}<ExternalLinkIcon class="size-3" />
									</a>
								{:else}
									<span class="text-muted-foreground text-sm">—</span>
								{/if}
								<div class="text-muted-foreground text-xs">
									{preview.strategy === 'app' ? `App ${preview.previewProjectSlug ?? ''}` : preview.environmentSlug ? `Environment ${preview.environmentSlug}` : ''}
									{#if preview.databases.length}· DB {preview.databases.join(', ')}{/if}
								</div>
							</Table.Cell>
							<Table.Cell class="hidden font-mono text-xs lg:table-cell">{preview.headSha.slice(0, 7)}</Table.Cell>
							<Table.Cell class="text-muted-foreground hidden text-sm md:table-cell" title={formatDateTime(preview.updatedAt)}>{formatRelative(preview.updatedAt)}</Table.Cell>
							<Table.Cell class="pr-4">
								{#if can.manage && preview.state !== 'closed'}
									<Button size="icon-sm" variant="ghost" aria-label={`Remove the preview of #${preview.number}`} onclick={() => teardown(preview)}>
										<TrashIcon />
									</Button>
								{/if}
							</Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>
		{/if}
	</Panel>
</div>
