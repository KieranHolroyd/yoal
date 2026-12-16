<script lang="ts">
	/**
	 * Status pages (docs/ALERTS.md §12, D425–D426): a public page per audience, its components
	 * mapped to uptime checks or projects. Each page is a static release of a project Yoal creates
	 * (`status-<slug>`), republished when a component changes state, so it stays up even when the
	 * control plane is not. Custom domains go through that project's Domains tab.
	 */
	import type {
		StatusComponent,
		StatusComponentState,
		StatusPageView,
		StatusPageVisibility
	} from '@yoal/contracts';
	import { createQuery, useQueryClient } from '@tanstack/svelte-query';
	import { resolve } from '$app/paths';
	import { toast } from '#lib/inbox/toast.js';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import EyeIcon from '@lucide/svelte/icons/eye';
	import GlobeIcon from '@lucide/svelte/icons/globe';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import RadioTowerIcon from '@lucide/svelte/icons/radio-tower';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import XIcon from '@lucide/svelte/icons/x';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Badge, type BadgeVariant } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { errorText } from '#lib/query.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import { formatDateTime, formatRelative } from '../../_lib/format.js';
	import { confirmAction } from '../../dashboards/_lib/ConfirmDialog.svelte';
	import {
		createStatusPage,
		deleteStatusPage,
		keys,
		listStatusPages,
		publishStatusPage,
		statusPagePreviewUrl,
		updateStatusPage
	} from './api.js';

	const queryClient = useQueryClient();
	const query = createQuery(() => ({
		queryKey: keys.statusPages,
		queryFn: ({ signal }) => listStatusPages(signal),
		refetchInterval: 60_000
	}));
	const pages = $derived(query.data?.pages ?? []);
	const sources = $derived(query.data?.sources ?? { uptime: [], projects: [] });
	const canEdit = $derived(pages[0]?.canEdit ?? true);

	const STATE: Record<StatusComponentState, { label: string; variant: BadgeVariant }> = {
		operational: { label: 'Operational', variant: 'success' },
		degraded: { label: 'Degraded', variant: 'warning' },
		outage: { label: 'Outage', variant: 'danger' },
		unknown: { label: 'No data', variant: 'neutral' }
	};

	function refresh() {
		void queryClient.invalidateQueries({ queryKey: keys.statusPages });
	}

	// --- editor -------------------------------------------------------------------------------------

	interface DraftComponent {
		name: string;
		description: string;
		/** `uptime:<ruleId>` or `project:<projectId>`. */
		source: string;
	}

	let open = $state(false);
	let editing = $state<StatusPageView | null>(null);
	let slug = $state('');
	let title = $state('');
	let description = $state('');
	let visibility = $state<StatusPageVisibility>('public');
	let components = $state<DraftComponent[]>([]);
	let saving = $state(false);
	let failure = $state<string | null>(null);

	function sourceKey(component: StatusComponent): string {
		return component.source.kind === 'uptime'
			? `uptime:${component.source.ruleId}`
			: `project:${component.source.projectId}`;
	}

	function openEditor(target: StatusPageView | null) {
		editing = target;
		slug = target?.slug ?? '';
		title = target?.title ?? '';
		description = target?.description ?? '';
		visibility = target?.visibility ?? 'public';
		components = (target?.components ?? []).map((component) => ({
			name: component.name,
			description: component.description,
			source: sourceKey(component)
		}));
		failure = null;
		open = true;
	}

	function addComponent() {
		const first = sources.uptime[0]
			? { source: `uptime:${sources.uptime[0].id}`, name: sources.uptime[0].name }
			: sources.projects[0]
				? { source: `project:${sources.projects[0].id}`, name: sources.projects[0].name }
				: null;
		if (!first) return;
		components = [...components, { ...first, description: '' }];
	}

	function built(): StatusComponent[] {
		return components.map((component) => {
			const [kind, id] = [
				component.source.slice(0, component.source.indexOf(':')),
				component.source.slice(component.source.indexOf(':') + 1)
			];
			return {
				name: component.name.trim(),
				description: component.description.trim(),
				source:
					kind === 'uptime' ? { kind: 'uptime', ruleId: id } : { kind: 'project', projectId: id }
			};
		});
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		failure = null;
		saving = true;
		try {
			const body = {
				title: title.trim(),
				description: description.trim(),
				visibility,
				components: built()
			};
			if (editing) {
				await updateStatusPage(editing.id, body);
				toast.success('Status page saved; it republishes in a moment');
			} else {
				const created = await createStatusPage({ slug: slug.trim(), ...body });
				toast.success(
					created.publishError
						? 'Status page created, but publishing failed'
						: 'Status page published'
				);
			}
			refresh();
			open = false;
		} catch (error) {
			failure = errorText(error, 'Could not save the status page.');
		} finally {
			saving = false;
		}
	}

	// --- row actions ----------------------------------------------------------------------------------

	let publishing = $state<string | null>(null);

	async function publish(target: StatusPageView) {
		publishing = target.id;
		try {
			const next = await publishStatusPage(target.id);
			if (next.publishError) toast.error(next.publishError);
			else toast.success('Status page republished');
			refresh();
		} catch (error) {
			toast.error(errorText(error, 'Could not publish the status page.'));
		} finally {
			publishing = null;
		}
	}

	function remove(target: StatusPageView) {
		confirmAction({
			title: `Delete ${target.title}?`,
			description: `The page stops updating. Its project${target.projectSlug ? ` (${target.projectSlug})` : ''} and last release stay until you delete the project too.`,
			confirmLabel: 'Delete status page',
			run: async () => {
				await deleteStatusPage(target.id);
				refresh();
				toast.success('Status page deleted');
			}
		});
	}

	function projectHref(projectSlug: string) {
		return resolve('/(dashboard)/projects/[slug]', { slug: projectSlug });
	}
</script>

<section class="space-y-3" aria-labelledby="status-heading">
	<div class="flex flex-wrap items-center gap-3">
		<h2 id="status-heading" class="mr-auto text-sm font-medium text-muted-foreground">
			Public pages that show whether your services are up, published as static sites and updated
			when a component changes state.
		</h2>
		{#if canEdit}
			<Button size="sm" onclick={() => openEditor(null)}><PlusIcon />New status page</Button>
		{/if}
	</div>

	{#if query.isPending}
		<Skeleton class="h-32" />
	{:else if query.error}
		<Notice tone="danger" title="Could not load status pages">{errorText(query.error)}</Notice>
	{:else if pages.length === 0}
		<EmptyState
			compact
			icon={RadioTowerIcon}
			title="No status pages yet"
			description="Add uptime checks or pick projects, then publish a page your users can check during an incident."
		>
			{#if canEdit}<Button variant="outline" onclick={() => openEditor(null)}
					><PlusIcon />New status page</Button
				>{/if}
		</EmptyState>
	{:else}
		{#each pages as statusPage (statusPage.id)}
			<Card.Root>
				<Card.Header class="flex flex-row flex-wrap items-start gap-3">
					<div class="min-w-0 flex-1 space-y-1">
						<Card.Title class="flex flex-wrap items-center gap-2">
							{statusPage.title}
							<Badge variant={STATE[statusPage.overall].variant}
								>{STATE[statusPage.overall].label}</Badge
							>
							{#if statusPage.visibility === 'private'}<Badge variant="outline">Members only</Badge
								>{/if}
						</Card.Title>
						<Card.Description class="flex flex-wrap items-center gap-x-3 gap-y-1">
							{#if statusPage.url}
								<!-- eslint-disable svelte/no-navigation-without-resolve -- the page's own public address -->
								<a
									href={statusPage.url}
									target="_blank"
									rel="noreferrer"
									class="inline-flex items-center gap-1 font-mono text-xs hover:underline"
									>{statusPage.url}<ExternalLinkIcon class="size-3" /></a
								>
								<!-- eslint-enable svelte/no-navigation-without-resolve -->
							{/if}
							<span
								class="text-xs"
								title={statusPage.publishedAt ? formatDateTime(statusPage.publishedAt) : ''}
								>{statusPage.publishedAt
									? `Published ${formatRelative(statusPage.publishedAt)}`
									: 'Not published yet'}</span
							>
						</Card.Description>
					</div>
					<div class="flex flex-wrap gap-1.5">
						<Button
							size="sm"
							variant="outline"
							href={statusPagePreviewUrl(statusPage.id)}
							target="_blank"
							rel="noreferrer"><EyeIcon />Preview</Button
						>
						{#if statusPage.canEdit}
							<Button
								size="sm"
								variant="outline"
								onclick={() => publish(statusPage)}
								disabled={publishing !== null}
								>{#if publishing === statusPage.id}<Spinner />{:else}<RefreshCwIcon
									/>{/if}Republish</Button
							>
							<Button
								size="icon-sm"
								variant="ghost"
								aria-label="Edit {statusPage.title}"
								onclick={() => openEditor(statusPage)}><PencilIcon /></Button
							>
							<Button
								size="icon-sm"
								variant="ghost"
								aria-label="Delete {statusPage.title}"
								onclick={() => remove(statusPage)}><Trash2Icon /></Button
							>
						{/if}
					</div>
				</Card.Header>
				<Card.Content class="space-y-3">
					{#if statusPage.publishError}
						<Notice tone="danger" title="The last publish failed">{statusPage.publishError}</Notice>
					{/if}
					{#if statusPage.components.length === 0}
						<p class="text-sm text-muted-foreground">
							No components yet: edit the page to add some.
						</p>
					{:else}
						<ul class="divide-y rounded-md border">
							{#each statusPage.components as component, index (index)}
								<li class="space-y-1.5 px-3 py-2">
									<div class="flex items-center gap-2 text-sm">
										<span class="min-w-0 flex-1 truncate font-medium">{component.name}</span>
										{#if component.uptime90 !== null}<span
												class="text-xs text-muted-foreground tabular-nums"
												>{(component.uptime90 * 100).toFixed(2)}%</span
											>{/if}
										<Badge variant={STATE[component.state].variant}
											>{STATE[component.state].label}</Badge
										>
									</div>
									<div class="flex h-4 gap-px" aria-hidden="true">
										{#each component.days as day (day.day)}
											<span
												class="min-w-0 flex-1 rounded-[1px] {day.uptime === null
													? 'bg-muted'
													: day.uptime >= 0.999
														? 'bg-success'
														: day.uptime >= 0.95
															? 'bg-warning'
															: 'bg-destructive'}"
												title="{day.day}: {day.uptime === null
													? 'no data'
													: `${(day.uptime * 100).toFixed(2)}%`}"
											></span>
										{/each}
									</div>
								</li>
							{/each}
						</ul>
					{/if}
					{#if statusPage.incidents.length}
						<div class="space-y-1">
							<p class="text-xs font-medium text-muted-foreground">Open incidents</p>
							{#each statusPage.incidents as incident, index (index)}
								<p class="text-sm">
									<span class="font-medium">{incident.component}</span>: {incident.title}
									<span class="text-xs text-muted-foreground"
										>since {formatRelative(incident.since)}</span
									>
								</p>
							{/each}
						</div>
					{/if}
					{#if statusPage.projectSlug}
						<p class="flex items-center gap-1.5 text-xs text-muted-foreground">
							<GlobeIcon class="size-3.5" />Served by project
							<a class="font-mono underline" href={projectHref(statusPage.projectSlug)}
								>{statusPage.projectSlug}</a
							>; add a custom domain from its Domains tab.
						</p>
					{/if}
				</Card.Content>
			</Card.Root>
		{/each}
	{/if}
</section>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-2xl">
		<form class="contents" onsubmit={save}>
			<Dialog.Header>
				<Dialog.Title>{editing ? `Edit ${editing.title}` : 'New status page'}</Dialog.Title>
				<Dialog.Description>
					A component shows an uptime check (down when every location fails) or a project (down when
					one of its critical alert rules fires).
				</Dialog.Description>
			</Dialog.Header>
			<div class="grid max-h-[60vh] gap-4 overflow-y-auto pr-1">
				<div class="grid gap-4 sm:grid-cols-2">
					<label class="block space-y-1.5">
						<span class="text-sm font-medium">Title</span>
						<Input bind:value={title} maxlength={100} placeholder="Acme status" required />
					</label>
					<label class="block space-y-1.5">
						<span class="text-sm font-medium">Slug</span>
						<Input
							bind:value={slug}
							maxlength={40}
							placeholder="acme"
							class="font-mono text-xs"
							disabled={editing !== null}
							required
						/>
						<span class="block text-xs text-muted-foreground"
							>Served by a project named <code>status-{slug || '…'}</code>.</span
						>
					</label>
				</div>
				<label class="block space-y-1.5">
					<span class="text-sm font-medium"
						>Description <span class="font-normal text-muted-foreground">(optional)</span></span
					>
					<Textarea bind:value={description} maxlength={500} rows={2} />
				</label>
				<label class="block space-y-1.5">
					<span class="text-sm font-medium">Who can see it</span>
					<NativeSelect.Root bind:value={visibility} class="w-full">
						<NativeSelect.Option value="public">Anyone with the address</NativeSelect.Option>
						<NativeSelect.Option value="private"
							>Signed-in members of this platform only</NativeSelect.Option
						>
					</NativeSelect.Root>
				</label>

				<fieldset class="space-y-2">
					<legend class="text-sm font-medium">Components</legend>
					{#each components as component, index (index)}
						<div class="grid gap-1.5 rounded-md border p-2 sm:grid-cols-[1fr_1fr_auto]">
							<Input
								bind:value={component.name}
								maxlength={80}
								placeholder="Website"
								aria-label="Component name"
								required
							/>
							<NativeSelect.Root bind:value={component.source} aria-label="Shows">
								{#if sources.uptime.length}
									<NativeSelect.OptGroup label="Uptime checks">
										{#each sources.uptime as rule (rule.id)}
											<NativeSelect.Option value="uptime:{rule.id}">{rule.name}</NativeSelect.Option
											>
										{/each}
									</NativeSelect.OptGroup>
								{/if}
								{#if sources.projects.length}
									<NativeSelect.OptGroup label="Projects">
										{#each sources.projects as project (project.id)}
											<NativeSelect.Option value="project:{project.id}"
												>{project.name}</NativeSelect.Option
											>
										{/each}
									</NativeSelect.OptGroup>
								{/if}
							</NativeSelect.Root>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label="Remove component"
								onclick={() => (components = components.filter((_, at) => at !== index))}
								><XIcon /></Button
							>
							<Input
								class="sm:col-span-3"
								bind:value={component.description}
								maxlength={300}
								placeholder="Optional description shown under the name"
								aria-label="Component description"
							/>
						</div>
					{/each}
					{#if sources.uptime.length + sources.projects.length === 0}
						<p class="text-xs text-muted-foreground">
							Create an uptime check (a rule of kind “Uptime check”) or a project first.
						</p>
					{:else}
						<Button
							variant="outline"
							size="sm"
							disabled={components.length >= 50}
							onclick={addComponent}><PlusIcon />Component</Button
						>
					{/if}
				</fieldset>
			</div>
			{#if failure}<p class="text-sm text-destructive" role="alert">{failure}</p>{/if}
			<Dialog.Footer>
				<Dialog.Close
					>{#snippet child({ props })}<Button {...props} variant="outline">Cancel</Button
						>{/snippet}</Dialog.Close
				>
				<Button type="submit" disabled={saving}>
					{#if saving}<Spinner />{/if}{editing ? 'Save and republish' : 'Create and publish'}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
