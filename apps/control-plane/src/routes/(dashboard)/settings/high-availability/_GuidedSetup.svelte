<script lang="ts">
	import CheckIcon from '@lucide/svelte/icons/check';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import CompassIcon from '@lucide/svelte/icons/compass';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import type { HaInitAnswers, HaInitApplyView, HaProfile } from '@yoal/contracts';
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
	import { NotAvailableError, applyInit, haKeys, planInit } from './_lib/ha-api.js';
	import {
		applyGate,
		changedAnswers,
		currentStep,
		optionLabel,
		profileLabel,
		settingInWords,
		setupSteps,
		stepLabel,
		stepRows,
		undoFacts,
		type SetupStepId
	} from './_lib/ha-setup.js';
	import type { PageData } from './$types';

	/**
	 * The guided setup (the dashboard's `yoal ha init`), one step open at a time:
	 *
	 * 1. Machines: two members in two zones, with one click to make a machine a member or add one.
	 * 2. Shared storage: the object store off the machines, which is also the arbiter.
	 * 3. Traffic: how visitors reach a healthy machine (the steering driver), in plain words.
	 * 4. Turn on: the features the profile needs, with one button (or the `yoal.env` lines). It
	 *    stays off until the arbiter works: see `turnOnGate`.
	 * 5. Checks: only what still blocks, each with its fix.
	 * 6. Finish: apply, then what to do next.
	 *
	 * The default path is the `ha` profile with every other answer at its default. The second
	 * profile (`ha-dr`), the certificate source, the exact flags and settings, and the way back to
	 * `single` are under "Advanced options". The server refuses the same things this page does.
	 */
	let {
		currentProfile,
		canApply,
		setup
	}: { currentProfile: HaProfile; canApply: boolean; setup: PageData['setup'] } = $props();

	const queryClient = useQueryClient();
	// Where the setup starts: the profile to reach, and open unless the install is already on HA.
	// Read once; the operator changes both from here on.
	const startProfile = untrack(() => currentProfile);
	let target = $state<HaProfile>(startProfile === 'single' ? 'ha' : startProfile);
	let expanded = $state(startProfile === 'single');
	let answers = $state<HaInitAnswers>({});
	let applying = $state(false);
	let applied = $state<HaInitApplyView | null>(null);
	let applyError = $state<string | null>(null);
	let advanced = $state(false);

	const plan = createQuery(() => ({
		queryKey: haKeys.plan(target, answers),
		queryFn: ({ signal }) => planInit(target, answers, signal),
		enabled: browser && expanded,
		placeholderData: keepPreviousData,
		staleTime: 0,
		// Quiet re-checks while something is still open, so a fixed machine or clock shows up. A
		// plan with nothing to change and nothing blocking is finished, and is left alone.
		refetchInterval: (query: { state: { data?: { ready: boolean; blockers: string[] } } }) =>
			query.state.data && !query.state.data.ready && query.state.data.blockers.length === 0
				? false
				: 30_000,
		retry: (count: number, error: Error) => !(error instanceof NotAvailableError) && count < 2
	}));
	const view = $derived(plan.data?.plan.profile === target ? plan.data : undefined);
	const stale = $derived(plan.isPlaceholderData);
	const gate = $derived(applyGate(view, { canApply, stale, applying }));
	const steps = $derived(setupSteps({ view, gate, currentProfile }));
	const rows = $derived(view ? stepRows(view) : null);
	const done = $derived(steps.filter((step) => step.state === 'done').length);
	const complete = $derived(view !== undefined && done === steps.length);

	// The open step: what the operator clicked, else the first step that still needs something.
	let picked = $state<SetupStepId | null>(null);
	const upNext = $derived(currentStep(steps));
	const shown = $derived(picked ?? upNext);
	let lastNext: SetupStepId | null = null;
	$effect(() => {
		// When a step completes, move on to the next one.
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

	function retarget(profile: HaProfile) {
		if (target === profile) return;
		target = profile;
		answers = {};
		applied = null;
		applyError = null;
		picked = null;
		expanded = true;
	}

	function answer(id: string, value: string) {
		answers = changedAnswers(view, { ...answers, [id]: value } as HaInitAnswers);
	}

	async function apply() {
		if (!gate.enabled) return;
		applying = true;
		applyError = null;
		try {
			applied = await applyInit(target, answers);
			await invalidateAll();
			await recheck();
		} catch (error) {
			applyError = errorText(error, 'Could not apply the profile.');
		} finally {
			applying = false;
		}
	}

	const question = (id: string) => view?.plan.questions.find((item) => item.id === id);
	const steering = $derived(question('steering'));
	const certificates = $derived(question('certificates'));
	const standbyRegion = $derived(question('standbyRegion'));
	const off = $derived(target === 'single');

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
</script>

<Panel
	id="guided-setup"
	title={currentProfile === 'single' ? 'Set up high availability' : 'High availability setup'}
	icon={CompassIcon}
	description={currentProfile === 'single'
		? 'A few steps from one machine to an install that keeps serving when a machine is lost.'
		: 'Review the setup, re-run its checks, change how traffic is steered, or turn it off.'}
>
	{#snippet actions()}
		{#if expanded && view}
			<Badge variant={complete ? 'success' : 'neutral'} class="tabular-nums"
				>{done} of {steps.length} done</Badge
			>
		{:else}
			<Badge variant={currentProfile === 'single' ? 'neutral' : 'success'}
				>{profileLabel[currentProfile]}</Badge
			>
		{/if}
	{/snippet}

	{#if !expanded}
		<div class="flex flex-wrap items-center justify-between gap-3">
			<p class="text-sm text-muted-foreground">
				This install runs the <span class="font-medium text-foreground"
					>{profileLabel[currentProfile]}</span
				> profile.
			</p>
			<Button variant="outline" size="sm" onclick={() => (expanded = true)}>Review setup</Button>
		</div>
	{:else}
		{#if off && currentProfile !== 'single'}
			<div
				class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2"
			>
				<p class="text-sm">
					<span class="font-medium">Turning high availability off.</span>
					Nothing changes until you finish the last step.
				</p>
				<Button variant="outline" size="sm" onclick={() => retarget(currentProfile)}
					>Keep it on</Button
				>
			</div>
		{/if}

		{#if currentProfile === 'single' && !off}
			<p class="mb-4 text-sm text-muted-foreground">
				You need two machines (three for automatic database failover) and an S3-compatible bucket
				that lives on none of them. Nothing already running changes until the last step.
			</p>
		{/if}

		{#if plan.isError && !view}
			{#if plan.error instanceof NotAvailableError}
				<p
					class="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
					role="status"
				>
					The setup is not available on this control plane yet. Use
					<code class="font-mono">yoal ha init --profile {target}</code> once it is.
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
							<span class="text-sm font-medium">{stepLabel(step.id, target)}</span>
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
										onchange={recheck}
									/>
								{:else if step.id === 'storage'}
									<SetupStorage
										rows={rows.storage}
										refreshing={plan.isFetching}
										onrefresh={recheck}
									/>
								{:else if step.id === 'traffic'}
									<SetupTraffic
										options={steering?.options ?? []}
										value={steering?.value ?? null}
										recommended={steering?.default ?? null}
										available={setup.steeringAvailable}
										rows={rows.traffic}
										disabled={stale}
										onselect={(id) => answer('steering', id)}
									/>
								{:else if step.id === 'features'}
									<SetupFeatures
										{view}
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
												{off ? 'High availability is off.' : `${profileLabel[target]} is applied.`}
											</p>
											{#if !off}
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
															Give the control plane a standby with
															<code class="font-mono text-xs">yoal ha control enrol</code> on the second
															control machine.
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
														: 'Nothing already running moves or restarts; you can turn it off again under Advanced options.'}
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
															? 'Turn high availability off'
															: `Apply ${profileLabel[target]}`}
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
					{#if !off}
						<section>
							<h3 class="text-sm font-semibold">Regions</h3>
							<fieldset class="mt-2 grid gap-3 sm:grid-cols-2">
								<legend class="sr-only">Profile</legend>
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
												checked={target === choice.id}
												onchange={() => retarget(choice.id)}
											/>
											{choice.title}
											{#if choice.id === currentProfile}<Badge variant="outline" class="ml-auto"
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
							<h3 class="text-sm font-semibold">Exactly what this profile sets</h3>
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
								<code class="font-mono">yoal ha preflight --profile {target}</code>, then
								<code class="font-mono"
									>yoal ha init --profile {target}{steering?.value
										? ` --steering ${steering.value}`
										: ''}</code
								>.
							</p>
						</section>
					{/if}

					{#if currentProfile !== 'single'}
						<section data-testid="ha-undo">
							<h3 class="text-sm font-semibold">Turn high availability off</h3>
							<ul class="mt-2 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
								{#each undoFacts as fact (fact)}<li>{fact}</li>{/each}
							</ul>
							{#if !off}
								<Button variant="outline" size="sm" class="mt-3" onclick={() => retarget('single')}>
									<RotateCcwIcon />Return to single…
								</Button>
							{/if}
						</section>
					{/if}
				</div>
			{/if}
		</div>
	{/if}
</Panel>
