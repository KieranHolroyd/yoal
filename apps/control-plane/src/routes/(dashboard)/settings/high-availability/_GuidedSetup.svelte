<script lang="ts">
	import CheckIcon from '@lucide/svelte/icons/check';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import CompassIcon from '@lucide/svelte/icons/compass';
	import CpuIcon from '@lucide/svelte/icons/cpu';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import ShieldIcon from '@lucide/svelte/icons/shield';
	import type {
		HaInitAnswers,
		HaInitApplyView,
		HaPlaneName,
		HaPlanes,
		HaPlanesUpdate,
		HaProfile
	} from '@yoal/contracts';
	import { untrack } from 'svelte';
	import { browser } from '$app/env';
	import { createQuery, keepPreviousData, useQueryClient } from '@tanstack/svelte-query';
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { errorText } from '#lib/query.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import Panel from '../../_lib/Panel.svelte';
	import SetupChecks from './_SetupChecks.svelte';
	import SetupFeatures from './_SetupFeatures.svelte';
	import SetupMachines from './_SetupMachines.svelte';
	import SetupStorage from './_SetupStorage.svelte';
	import SetupTraffic from './_SetupTraffic.svelte';
	import { NotAvailableError, applyInit, haKeys, planInit, type HaInitTarget } from './_lib/ha-api.js';
	import {
		anyPlaneHa,
		applyGate,
		changedAnswers,
		currentStep,
		isPlaneHa,
		optionLabel,
		planeDescriptions,
		planeLabels,
		planeModeLabel,
		settingInWords,
		setupSteps,
		stepLabel,
		stepRows,
		undoFacts,
		type SetupStepId
	} from './_lib/ha-setup.js';
	import type { PageData } from './$types';

	/**
	 * Three-plane guided HA setup (HA-PLANES H29–H35):
	 *
	 * 1. Workloads (Priority 1 — always HA): apps, ingress, certs, steering, databases.
	 * 2. Agent (Priority 2 — high-priority HA): node runtime, capabilities, clocks, autonomous failover.
	 * 3. Control Plane (Optional HA): runs cleanly in single mode inside an HA fleet, or upgrades
	 *    independently to Warm Standby (`CONTROL_STANDBY`).
	 */
	let {
		currentProfile,
		currentPlanes,
		canApply,
		setup
	}: {
		currentProfile: HaProfile;
		currentPlanes: HaPlanes;
		canApply: boolean;
		setup: PageData['setup'];
	} = $props();

	const queryClient = useQueryClient();
	const startPlanes = untrack(() => currentPlanes);
	let activePlane = $state<HaPlaneName>('workloads');
	let targetPlanes = $state<HaPlanesUpdate>(
		startPlanes.workloads === 'single'
			? { workloads: 'ha', agent: 'ha' }
			: { workloads: startPlanes.workloads, agent: startPlanes.agent }
	);
	let expanded = $state(!anyPlaneHa(startPlanes));
	let answers = $state<HaInitAnswers>({});
	let applying = $state(false);
	let applied = $state<HaInitApplyView | null>(null);
	let applyError = $state<string | null>(null);
	let advanced = $state(false);

	const initTarget = $derived<HaInitTarget>({ planes: targetPlanes });
	const plan = createQuery(() => ({
		queryKey: haKeys.plan(initTarget, answers),
		queryFn: ({ signal }) => planInit(initTarget, answers, signal),
		enabled: browser && expanded,
		placeholderData: keepPreviousData,
		staleTime: 0,
		refetchInterval: (query: { state: { data?: { ready: boolean; blockers: string[] } } }) =>
			query.state.data && !query.state.data.ready && query.state.data.blockers.length === 0
				? false
				: 30_000,
		retry: (count: number, error: Error) => !(error instanceof NotAvailableError) && count < 2
	}));
	const view = $derived(plan.data);
	const stale = $derived(plan.isPlaceholderData);
	const gate = $derived(applyGate(view, { canApply, stale, applying }));
	const steps = $derived(setupSteps({ view, gate, currentProfile, currentPlanes }));
	const rows = $derived(view ? stepRows(view) : null);
	const done = $derived(steps.filter((step) => step.state === 'done').length);
	const complete = $derived(view !== undefined && done === steps.length);

	const off = $derived(
		view !== undefined &&
			view.plan.turningOff.length > 0 &&
			view.plan.turningOff.length === view.plan.targetedPlanes.length
	);
	const controlOnly = $derived(
		activePlane === 'controlPlane' &&
			targetPlanes.controlPlane !== undefined &&
			targetPlanes.workloads === undefined
	);
	const workloadsTarget = $derived<HaProfile>(
		targetPlanes.workloads ?? currentPlanes.workloads
	);

	// The open step: what the operator clicked, else the first step that still needs something.
	let picked = $state<SetupStepId | null>(null);
	const upNext = $derived(currentStep(steps));
	const shown = $derived(picked ?? upNext);
	let lastNext: SetupStepId | null = null;
	$effect(() => {
		if (lastNext !== null && lastNext !== upNext) picked = null;
		lastNext = upNext;
	});

	function recheck() {
		return queryClient.invalidateQueries({ queryKey: ['ha-setup'] });
	}

	// A settings change restarts the control plane; check again as soon as it is back.
	let wasInFlight = false;
	$effect(() => {
		const inFlight = setup.config.inFlight;
		if (wasInFlight && !inFlight) void recheck();
		wasInFlight = inFlight;
	});

	function selectPlane(plane: HaPlaneName, next: HaPlanesUpdate) {
		activePlane = plane;
		targetPlanes = next;
		answers = {};
		applied = null;
		applyError = null;
		picked = null;
		expanded = true;
	}

	function openPlane(plane: HaPlaneName) {
		if (plane === 'workloads') {
			selectPlane('workloads', {
				workloads: currentPlanes.workloads === 'single' ? 'ha' : currentPlanes.workloads,
				agent: currentPlanes.agent === 'standard' ? 'ha' : currentPlanes.agent
			});
		} else if (plane === 'agent') {
			selectPlane('agent', { agent: 'ha' });
		} else {
			selectPlane('controlPlane', { controlPlane: 'ha' });
		}
	}

	function answer(id: string, value: string) {
		answers = changedAnswers(view, { ...answers, [id]: value } as HaInitAnswers);
	}

	async function apply() {
		if (!gate.enabled) return;
		applying = true;
		applyError = null;
		try {
			applied = await applyInit(initTarget, answers);
			await invalidateAll();
			await recheck();
		} catch (error) {
			applyError = errorText(error, 'Could not apply high availability.');
		} finally {
			applying = false;
		}
	}

	const question = (id: string) => view?.plan.questions.find((item) => item.id === id);
	const steering = $derived(question('steering'));
	const certificates = $derived(question('certificates'));
	const standbyRegion = $derived(question('standbyRegion'));

	const stepTone = {
		done: 'bg-success/15 text-success',
		current: 'bg-primary text-primary-foreground',
		blocked: 'bg-warning/15 text-warning',
		todo: 'bg-muted text-muted-foreground'
	};

	const regionChoices: ReadonlyArray<{
		id: Exclude<HaProfile, 'single'>;
		title: string;
		summary: string;
	}> = [
		{
			id: 'ha',
			title: 'One region',
			summary: 'Members in two or more zones of one region. Failover is automatic.'
		},
		{
			id: 'ha-dr',
			title: 'With a standby region',
			summary:
				'The same, plus a second region that holds async database replicas. A person promotes it when the first region is lost.'
		}
	];

	const planeIcons = {
		workloads: LayersIcon,
		agent: CpuIcon,
		controlPlane: ShieldIcon
	} as const;

	const cliPreview = $derived.by(() => {
		const parts: string[] = [];
		if (targetPlanes.workloads) parts.push(`--workloads ${targetPlanes.workloads}`);
		if (targetPlanes.agent) parts.push(`--agent ${targetPlanes.agent}`);
		if (targetPlanes.controlPlane) parts.push(`--control-plane ${targetPlanes.controlPlane}`);
		if (steering?.value) parts.push(`--steering ${steering.value}`);
		return `yoal ha init ${parts.join(' ')}`.trim();
	});
</script>

<Panel
	id="guided-setup"
	title={!anyPlaneHa(currentPlanes) ? 'Set up high availability' : 'High availability planes'}
	icon={CompassIcon}
	description="Configure Workloads, Agent and Control Plane HA independently. Workloads and Agent HA work without a standby control plane."
>
	{#snippet actions()}
		{#if expanded && view}
			<Badge variant={complete ? 'success' : 'neutral'} class="tabular-nums"
				>{done} of {steps.length} done</Badge
			>
		{:else}
			<Badge variant={anyPlaneHa(currentPlanes) ? 'success' : 'neutral'}
				>{anyPlaneHa(currentPlanes) ? 'HA configured' : 'Single'}</Badge
			>
		{/if}
	{/snippet}

	<!-- Three Plane Cards -->
	<div class="mb-5 grid gap-3 lg:grid-cols-3" data-testid="ha-plane-cards">
		{#each ['workloads', 'agent', 'controlPlane'] as const as plane (plane)}
			{@const Icon = planeIcons[plane]}
			{@const mode = currentPlanes[plane]}
			{@const haOn = isPlaneHa(currentPlanes, plane)}
			{@const selected = expanded && activePlane === plane}
			{@const meta = planeDescriptions[plane]}
			<div
				class="flex flex-col justify-between rounded-lg border p-3.5 transition-colors {selected
					? 'border-primary bg-primary/5'
					: 'bg-background'}"
				data-plane-card={plane}
			>
				<div>
					<div class="flex items-center justify-between gap-2">
						<span class="inline-flex items-center gap-1.5 text-sm font-semibold">
							<Icon class="size-4 text-muted-foreground" aria-hidden="true" />
							{planeLabels[plane]}
						</span>
						<Badge variant={haOn ? 'success' : 'neutral'}>{planeModeLabel(plane, mode)}</Badge>
					</div>
					<p class="mt-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
						{meta.priority}
					</p>
					<p class="mt-1.5 text-xs text-muted-foreground">{meta.summary}</p>
					{#if !haOn && plane === 'controlPlane'}
						<p class="mt-2 rounded bg-muted/50 px-2 py-1.5 text-[11px] text-muted-foreground">
							{meta.singleNote}
						</p>
					{/if}
				</div>
				<div class="mt-3 flex flex-wrap items-center gap-2">
					<Button
						size="sm"
						variant={selected ? 'default' : 'outline'}
						class="h-7 text-xs"
						onclick={() => openPlane(plane)}
					>
						{#if plane === 'controlPlane'}
							{haOn ? 'Manage standby' : 'Upgrade to Warm Standby'}
						{:else if plane === 'agent'}
							{haOn ? 'Review Agent HA' : 'Enable Agent HA'}
						{:else}
							{haOn ? 'Configure Workloads' : 'Set up Workloads HA'}
						{/if}
					</Button>
				</div>
			</div>
		{/each}
	</div>

	{#if !expanded}
		<div class="flex flex-wrap items-center justify-between gap-3">
			<p class="text-sm text-muted-foreground">
				Workloads: <span class="font-medium text-foreground">{planeModeLabel('workloads', currentPlanes.workloads)}</span> ·
				Agent: <span class="font-medium text-foreground">{planeModeLabel('agent', currentPlanes.agent)}</span> ·
				Control Plane: <span class="font-medium text-foreground">{planeModeLabel('controlPlane', currentPlanes.controlPlane)}</span>.
			</p>
			<Button variant="outline" size="sm" onclick={() => openPlane('workloads')}>Review setup</Button>
		</div>
	{:else}
		{#if off}
			<div
				class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2"
			>
				<p class="text-sm">
					<span class="font-medium"
						>Turning {view?.plan.turningOff.map((plane) => planeLabels[plane]).join(' and ')} HA off.</span
					>
					Nothing changes until you finish the last step.
				</p>
				<Button
					variant="outline"
					size="sm"
					onclick={() => openPlane(activePlane)}>Keep it on</Button
				>
			</div>
		{:else if controlOnly}
			<p class="mb-4 text-sm text-muted-foreground">
				<span class="font-medium text-foreground">Optional Control Plane Warm Standby:</span> adds a
				second control node and an arbiter lease so the dashboard and deploys survive losing the primary
				control host. Workloads and Agent HA keep working even if you skip this.
			</p>
		{:else if currentPlanes.workloads === 'single'}
			<p class="mb-4 text-sm text-muted-foreground">
				Setting up <span class="font-medium text-foreground">Workloads HA + Agent HA</span> with
				<span class="font-medium text-foreground">Control Plane in single mode</span>: you need two
				workload machines (three data nodes for automatic database failover) and an off-node object
				store. No second control-plane host is required.
			</p>
		{/if}

		{#if plan.isError && !view}
			{#if plan.error instanceof NotAvailableError}
				<p
					class="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
					role="status"
				>
					The setup is not available on this control plane yet. Use
					<code class="font-mono">{cliPreview}</code> once it is.
				</p>
			{:else}
				<p
					class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm"
					role="alert"
				>
					{errorText(plan.error, 'Could not check this install.')}
					<Button variant="link" size="sm" class="h-auto p-0" onclick={recheck}>Try again</Button>
				</p>
			{/if}
		{:else}
			<ol class="space-y-2" aria-label="Setup steps" class:opacity-70={stale}>
				{#each steps as step, index (step.id)}
					{@const isOpen = shown === step.id && view !== undefined}
					<li
						class="rounded-lg border {isOpen ? 'border-foreground/20 shadow-xs' : ''}"
						data-step={step.id}
						data-state={step.state}
					>
						<button
							type="button"
							class="flex w-full items-center gap-3 px-3 py-2.5 text-left"
							aria-expanded={isOpen}
							disabled={!view}
							onclick={() => (picked = isOpen ? null : step.id)}
						>
							<span
								class="flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium {stepTone[
									step.state
								]}"
							>
								{#if step.state === 'done'}<CheckIcon class="size-3.5" />{:else}{index + 1}{/if}
							</span>
							<span class="text-sm font-medium">{stepLabel(step.id, off)}</span>
							<span class="min-w-0 flex-1 truncate text-xs text-muted-foreground"
								>{step.summary}</span
							>
							{#if isOpen}
								<ChevronDownIcon class="size-4 shrink-0 text-muted-foreground" />
							{:else}
								<ChevronRightIcon class="size-4 shrink-0 text-muted-foreground" />
							{/if}
						</button>
						{#if isOpen && view && rows}
							<div class="border-t px-3 py-4">
								{#if step.id === 'machines'}
									<SetupMachines
										machines={setup.machines}
										rows={rows.machines}
										canEdit={setup.canEditMachines}
										mode={controlOnly ? 'controlPlane' : 'workloads'}
										onchange={recheck}
									/>
								{:else if step.id === 'storage'}
									<SetupStorage
										rows={rows.storage}
										needsArbiter={view.plan.preflight.includes('arbiter-conditional-writes')}
										refreshing={plan.isFetching}
										onrefresh={recheck}
									/>
								{:else if step.id === 'traffic'}
									<SetupTraffic
										options={steering?.options ?? []}
										value={steering?.value ?? null}
										recommended={steering?.default ?? null}
										available={setup.steeringAvailable}
										balancer={setup.balancer}
										rows={rows.traffic}
										disabled={stale}
										onselect={(id) => answer('steering', id)}
									/>
								{:else if step.id === 'features'}
									<SetupFeatures
										{view}
										{targetPlanes}
										{answers}
										config={setup.config}
										canTurnOn={setup.canTurnOn}
										controlHosts={setup.controlHosts}
									/>
								{:else if step.id === 'checks'}
									<SetupChecks
										{view}
										rows={rows.checks}
										waiting={off ? 0 : rows.features.length}
										refreshing={plan.isFetching}
										onrefresh={recheck}
									/>
								{:else}
									<!-- Finish -->
									<div class="space-y-4" aria-live="polite">
										{#if step.state === 'done'}
											<p class="flex items-center gap-2 text-sm font-medium">
												<CheckIcon class="size-4 text-success" />
												{#if off}
													Selected HA plane{view.plan.turningOff.length === 1 ? '' : 's'} turned off.
												{:else if controlOnly}
													Control Plane Warm Standby is applied.
												{:else}
													{planeLabels[activePlane]} HA is applied.
												{/if}
											</p>
											{#if !off && !controlOnly}
												<div>
													<p class="text-sm font-medium">What to do next</p>
													<ol
														class="mt-2 list-decimal space-y-1.5 pl-5 text-sm text-muted-foreground"
													>
														<li>
															<a
																class="font-medium text-foreground underline underline-offset-4"
																href={resolve('/(dashboard)/databases')}
																>Give each database a replica</a
															>
															on another machine, so it has something to fail over to.
														</li>
														<li>
															<a
																class="font-medium text-foreground underline underline-offset-4"
																href={resolve('/(dashboard)/projects')}
																>Run each app in two or more copies</a
															>; Yoal places them in different zones.
														</li>
														<li>
															<a
																class="font-medium text-foreground underline underline-offset-4"
																href="{resolve(
																	'/(dashboard)/settings/high-availability'
																)}?tab=drills">Run a drill</a
															>
															to see a failover happen before a real outage.
														</li>
														{#if currentPlanes.controlPlane === 'single'}
															<li>
																Optional: upgrade the Control Plane card above to Warm Standby if you
																also need continuous dashboard and deploy availability during a
																control-host outage.
															</li>
														{/if}
													</ol>
												</div>
											{/if}
										{:else}
											<div>
												<p class="text-sm font-medium">
													{off ? 'Finishing does this' : 'Applying does this'}
												</p>
												{#if view.settingsToChange.length === 0}
													<p class="mt-1 text-sm text-muted-foreground">
														Nothing: these settings are already in place.
													</p>
												{:else}
													<ul class="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
														{#each view.settingsToChange as setting (setting.path)}
															<li>{settingInWords(setting)}</li>
														{/each}
													</ul>
												{/if}
												<p class="mt-2 text-xs text-muted-foreground">
													It is one change, recorded in the audit log. {off
														? ''
														: 'Nothing already running moves or restarts; each plane can be turned off independently under Advanced options.'}
												</p>
											</div>
											{#each view.plan.notes as note (note)}
												<p
													class="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
												>
													{note}
												</p>
											{/each}
											<div class="flex flex-wrap items-center gap-3">
												<Button disabled={!gate.enabled} onclick={apply} data-testid="ha-apply">
													{applying
														? 'Applying…'
														: off
															? 'Turn off selected HA'
															: controlOnly
																? 'Apply Control Plane Warm Standby'
																: `Apply ${planeLabels[activePlane]} HA`}
												</Button>
												{#if !gate.enabled && !applying}
													<span class="text-xs text-muted-foreground"
														>Finish the steps above first.</span
													>
												{/if}
											</div>
											{#if !gate.enabled && gate.reasons.length > 0 && !applying}
												<ul class="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
													{#each gate.reasons as reason (reason)}<li>{reason}</li>{/each}
												</ul>
											{/if}
											{#if applyError}
												<p class="text-sm text-destructive" role="alert">{applyError}</p>
											{/if}
										{/if}
										{#if applied && applied.applied.length > 0}
											<p class="text-xs text-muted-foreground">
												Changed: <span class="font-mono"
													>{applied.applied.map((change) => change.path).join(', ')}</span
												>.
											</p>
										{/if}
									</div>
								{/if}
							</div>
						{/if}
					</li>
				{/each}
			</ol>
			{#if !view}
				<p class="mt-3 text-sm text-muted-foreground" role="status">Checking this install…</p>
			{/if}
		{/if}

		<!-- Everything a basic setup does not need. -->
		<div class="mt-5 border-t pt-3">
			<button
				type="button"
				class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
				aria-expanded={advanced}
				onclick={() => (advanced = !advanced)}
			>
				<ChevronRightIcon class="size-3 transition-transform {advanced ? 'rotate-90' : ''}" />
				Advanced options
			</button>
			{#if advanced}
				<div class="mt-3 space-y-5">
					{#if !off && activePlane === 'workloads'}
						<section>
							<h3 class="text-sm font-semibold">Regions</h3>
							<fieldset class="mt-2 grid gap-3 sm:grid-cols-2">
								<legend class="sr-only">Workloads region mode</legend>
								{#each regionChoices as choice (choice.id)}
									<label
										class="flex cursor-pointer flex-col gap-1 rounded-lg border p-3 text-sm hover:bg-muted/40 has-[:checked]:border-primary has-[:checked]:bg-primary/5"
									>
										<span class="flex items-center gap-2 font-medium">
											<input
												type="radio"
												name="ha-profile"
												class="size-4"
												value={choice.id}
												checked={workloadsTarget === choice.id}
												onchange={() =>
													selectPlane('workloads', {
														workloads: choice.id,
														agent: currentPlanes.agent === 'standard' ? 'ha' : currentPlanes.agent
													})}
											/>
											{choice.title}
											{#if choice.id === currentPlanes.workloads}<Badge variant="outline" class="ml-auto"
													>Current</Badge
												>{/if}
										</span>
										<span class="text-xs text-muted-foreground">{choice.summary}</span>
									</label>
								{/each}
							</fieldset>
							{#if standbyRegion}
								<label class="mt-3 flex max-w-sm flex-col gap-1 text-xs">
									<span class="font-medium">Standby region</span>
									<NativeSelect.Root
										value={standbyRegion.value ?? ''}
										disabled={stale}
										onchange={(event) => answer('standbyRegion', event.currentTarget.value)}
									>
										{#if standbyRegion.value === null}<NativeSelect.Option value="" disabled
												>Choose one</NativeSelect.Option
											>{/if}
										{#each standbyRegion.options as option (option)}
											<NativeSelect.Option value={option}>{option}</NativeSelect.Option>
										{/each}
									</NativeSelect.Root>
									{#if standbyRegion.options.length === 0}
										<span class="text-destructive"
											>No other region has an online data machine yet. Set a region on a machine in
											Nodes → Edit.</span
										>
									{/if}
								</label>
							{/if}
						</section>

						{#if certificates}
							<section>
								<h3 class="text-sm font-semibold">Certificates</h3>
								<label class="mt-2 flex max-w-sm flex-col gap-1 text-xs">
									<span class="text-muted-foreground">{certificates.prompt}</span>
									<NativeSelect.Root
										value={certificates.value ?? ''}
										disabled={stale}
										onchange={(event) => answer('certificates', event.currentTarget.value)}
									>
										{#each certificates.options as option (option)}
											<NativeSelect.Option value={option}
												>{optionLabel(option)}{option === certificates.default
													? ' (default)'
													: ''}</NativeSelect.Option
											>
										{/each}
									</NativeSelect.Root>
								</label>
							</section>
						{/if}
					{/if}

					{#if view}
						<section>
							<h3 class="text-sm font-semibold">Exactly what this change sets</h3>
							<div class="mt-2 grid gap-3 lg:grid-cols-2">
								<div class="rounded-md border p-3">
									<p class="text-xs font-medium">Feature flags</p>
									{#if view.plan.flags.length === 0}
										<p class="mt-1 text-xs text-muted-foreground">None.</p>
									{:else}
										<ul class="mt-1.5 flex flex-wrap gap-1">
											{#each view.plan.flags as flag (flag.name)}
												<li>
													<Badge
														variant={view.flagsToChange.some((change) => change.name === flag.name)
															? 'warning'
															: 'outline'}
														class="font-mono text-[11px]">{flag.env}</Badge
													>
												</li>
											{/each}
										</ul>
									{/if}
								</div>
								<div class="rounded-md border p-3">
									<p class="text-xs font-medium">Cluster settings</p>
									<ul class="mt-1.5 space-y-0.5 text-xs">
										{#each view.plan.settings as setting (setting.path)}
											<li class="flex flex-wrap gap-1">
												<span class="font-mono">{setting.path}</span> →
												<span class="font-mono"
													>{Array.isArray(setting.value)
														? `[${setting.value.join(', ')}]`
														: String(setting.value)}</span
												>
												{#if !view.settingsToChange.some((change) => change.path === setting.path)}<span
														class="text-muted-foreground">(already set)</span
													>{/if}
											</li>
										{/each}
									</ul>
								</div>
							</div>
							<p class="mt-2 text-xs text-muted-foreground">
								The same from a terminal:
								<code class="font-mono">yoal ha preflight</code>, then
								<code class="font-mono">{cliPreview}</code>.
							</p>
						</section>
					{/if}

					{#if anyPlaneHa(currentPlanes)}
						<section data-testid="ha-undo">
							<h3 class="text-sm font-semibold">Turn high availability off</h3>
							<ul class="mt-2 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
								{#each undoFacts as fact (fact)}<li>{fact}</li>{/each}
							</ul>
							<div class="mt-3 flex flex-wrap gap-2">
								{#if currentPlanes.controlPlane === 'ha'}
									<Button
										variant="outline"
										size="sm"
										onclick={() => selectPlane('controlPlane', { controlPlane: 'single' })}
									>
										<RotateCcwIcon />Return Control Plane to single…
									</Button>
								{/if}
								{#if currentPlanes.workloads !== 'single' || currentPlanes.agent === 'ha'}
									<Button
										variant="outline"
										size="sm"
										onclick={() =>
											selectPlane('workloads', {
												workloads: 'single',
												agent: 'standard',
												controlPlane: 'single'
											})}
									>
										<RotateCcwIcon />Return all planes to single…
									</Button>
								{/if}
							</div>
						</section>
					{/if}
				</div>
			{/if}
		</div>
	{/if}
</Panel>
