<script lang="ts">
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import PowerIcon from '@lucide/svelte/icons/power';
	import {
		FEATURE_FLAGS,
		type FeatureName,
		type HaInitAnswers,
		type HaInitPlanView,
		type HaPlanesUpdate
	} from '@yoal/contracts';
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { runAction } from '#lib/actions.js';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import ConfigProgress from '../ConfigProgress.svelte';
	import { turnOnGate } from './_lib/ha-setup.js';
	import type { PageData } from './$types';

	/**
	 * The setup's Turn on step. High availability is built from features that ship off; this turns
	 * on the ones the profile needs with one button, through the same helper as Platform → Environment → Switches
	 * (it writes `yoal.env` and restarts the control plane). Where that helper cannot be used (not
	 * the owner, not an installed release, a second control-plane host) the exact lines are shown
	 * instead, as `yoal ha init` prints them.
	 */
	let {
		view,
		targetPlanes,
		answers,
		config,
		canTurnOn,
		controlHosts
	}: {
		view: HaInitPlanView;
		targetPlanes?: HaPlanesUpdate;
		answers: HaInitAnswers;
		config: PageData['setup']['config'];
		canTurnOn: boolean;
		controlHosts: number;
	} = $props();

	const off = $derived(
		view.plan.turningOff.length > 0 &&
			view.plan.turningOff.length === view.plan.targetedPlanes.length
	);
	const pending = $derived(view.flagsToChange);
	const helper = $derived(config.availability === 'ready' || config.availability === 'local');
	const oneClick = $derived(canTurnOn && helper);
	/** A dev server has saved the lines but still runs without them until it is restarted. */
	const savedLocally = $derived(config.availability === 'local' && config.restartPending);
	const lines = $derived(pending.map((flag) => flag.env).join('\n'));
	// One of the features locks the control plane without an arbiter; nothing is offered until it works.
	const gate = $derived(turnOnGate(view));
	let showList = $state(false);
	let submitting = $state(false);

	async function turnOn() {
		submitting = true;
		const result = await runAction(
			'?/enableFeatures',
			{
				profile: view.plan.profile,
				...(targetPlanes ? { planes: JSON.stringify(targetPlanes) } : {}),
				answers: JSON.stringify(answers)
			},
			{ apply: false }
		);
		submitting = false;
		// The queued change shows as in flight; ConfigProgress follows it across the restart.
		if (result.type === 'success') await invalidateAll();
	}

	const describe = (name: string) => FEATURE_FLAGS[name as FeatureName]?.description ?? '';
	const why = $derived(
		!canTurnOn
			? 'Only the owner can change the server’s settings from the dashboard.'
			: config.availability === 'unmanaged'
				? 'This control plane is not an installed release, so its settings come from its environment.'
				: config.availability === 'not-enabled'
					? 'Dashboard settings are not enabled on this host yet. Run sudo yoal-update-self check on the server once, or add the lines by hand.'
					: ''
	);
</script>

<div class="space-y-4">
	{#if pending.length === 0 && !config.inFlight}
		<p class="text-sm text-muted-foreground">
			{off
				? 'The high availability features are off on this control plane.'
				: 'Every feature this setup needs is running on this control plane.'}
		</p>
	{:else}
		<p class="text-sm text-muted-foreground">
			{#if off}
				Turning high availability off stops {pending.length} feature{pending.length === 1
					? ''
					: 's'}.
			{:else}
				High availability is built from {pending.length} feature{pending.length === 1 ? '' : 's'} that
				{pending.length === 1 ? 'is' : 'are'} off on a new install.
			{/if}
			The dashboard restarts for a few seconds; your sites and apps keep serving.
		</p>

		<ConfigProgress
			status={config.status}
			pending={config.pending}
			inFlight={config.inFlight}
			sections={['system']}
			availability={config.availability === 'local' ? 'local' : 'ready'}
			restartPending={config.restartPending}
		/>

		{#if pending.length > 0 && !gate.enabled}
			<p
				class="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
				role="status"
				data-testid="ha-turn-on-blocked"
			>
				{gate.reason}
			</p>
		{:else if pending.length > 0 && !savedLocally}
			{#if oneClick}
				<div class="flex flex-wrap items-center gap-3">
					<Button
						onclick={turnOn}
						disabled={submitting || config.inFlight}
						data-testid="ha-turn-on"
					>
						<PowerIcon />
						{submitting || config.inFlight
							? 'Working…'
							: off
								? `Turn off ${pending.length} feature${pending.length === 1 ? '' : 's'} and restart`
								: `Turn on ${pending.length} feature${pending.length === 1 ? '' : 's'} and restart`}
					</Button>
					{#if config.availability === 'local'}
						<span class="text-xs text-muted-foreground"
							>On a dev server: saved locally, then restart it yourself.</span
						>
					{/if}
				</div>
				{#if controlHosts > 1}
					<p class="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
						This install has {controlHosts} control-plane hosts. The button changes this one; add the
						same lines to <code class="font-mono">/etc/yoal/yoal.env</code> on the others and restart
						them, or the “same features on every host” check keeps failing.
					</p>
				{/if}
			{:else}
				<div class="space-y-2 rounded-md border p-3">
					<p class="text-sm font-medium">Add these lines on the server</p>
					<p class="text-xs text-muted-foreground">
						{why}
						Put them in <code class="font-mono">/etc/yoal/yoal.env</code> on every control-plane
						host, then run <code class="font-mono">systemctl restart yoal-control-plane</code>.
					</p>
					<pre
						class="overflow-x-auto rounded bg-muted px-2 py-1.5 font-mono text-xs select-all">{lines}</pre>
					<CopyButton value={lines} label="Copy lines" />
				</div>
			{/if}

			<div>
				<button
					type="button"
					class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
					aria-expanded={showList}
					onclick={() => (showList = !showList)}
				>
					<ChevronRightIcon class="size-3 transition-transform {showList ? 'rotate-90' : ''}" />
					What gets turned {off ? 'off' : 'on'}
				</button>
				{#if showList}
					<ul class="mt-2 divide-y rounded-md border text-xs">
						{#each pending as flag (flag.name)}
							<li class="px-3 py-2">
								<code class="font-mono font-medium">{flag.env}</code>
								{#if describe(flag.name)}<p class="mt-0.5 text-muted-foreground">
										{describe(flag.name)}
									</p>{/if}
							</li>
						{/each}
					</ul>
					{#if oneClick}
						<p class="mt-2 text-xs text-muted-foreground">
							The same switches are on
							<a class="underline underline-offset-4" href={resolve('/(dashboard)/settings/system')}
								>Platform → Environment → Switches</a
							>, one by one.
						</p>
					{/if}
				{/if}
			</div>
		{/if}
	{/if}
</div>
