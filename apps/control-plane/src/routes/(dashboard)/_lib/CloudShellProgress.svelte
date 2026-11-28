<script lang="ts">
	import { onMount } from 'svelte';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleIcon from '@lucide/svelte/icons/circle';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { cloudShell, diskLabel } from '#lib/cloud-shell/cloud-shell.svelte.js';
	import type { ConnectProgress } from '../projects/[slug]/_components/ContainerShell.svelte';

	/**
	 * The steps between "Start" and a live prompt (D236): the node picking the start up, preparing
	 * the home disk and image, starting the container, then the terminal opening a session. The
	 * first three come from `shell.progress` (what the node has fetched and reported), the last
	 * from the terminal itself (bind:connect on ContainerShell).
	 */
	let {
		connect = null,
		reconnecting = false,
		retries = 0
	}: {
		/** The terminal's own progress once it is mounted; null before (or once live). */
		connect?: ConnectProgress | null;
		/** The terminal lost its stream and the browser is retrying it. */
		reconnecting?: boolean;
		/** Extra tries the terminal makes to open a session, for "try 2 of 4". */
		retries?: number;
	} = $props();

	/** A node that has not reported for this long is probably gone (heartbeats are every 10 s). */
	const NODE_STALE_MS = 35_000;
	/** After this long preparing, say the first start pulls the image. */
	const SLOW_PULL_MS = 15_000;
	/** After this long, say when the start gives up. */
	const VERY_SLOW_MS = 3 * 60_000;

	type StepState = 'done' | 'active' | 'pending' | 'warn';
	interface Step {
		key: string;
		label: string;
		state: StepState;
		detail?: string | null;
		/** Epoch ms the step began, for its timer. */
		since?: number | null;
	}

	let now = $state(Date.now());
	onMount(() => {
		const clock = setInterval(() => (now = Date.now()), 1_000);
		return () => clearInterval(clock);
	});

	const shell = $derived(cloudShell.shell);
	const progress = $derived(shell?.status === 'starting' ? (shell.progress ?? null) : null);
	const nodeName = $derived(shell?.node?.name ?? 'its node');
	const startedAt = $derived(shell?.startedAt ? Date.parse(shell.startedAt) : null);
	const pickedUpAt = $derived(progress?.pickedUpAt ? Date.parse(progress.pickedUpAt) : null);
	const image = $derived(shell?.image.split('/').pop() ?? 'the shell image');

	/** 0 asking the node, 1 preparing, 2 starting the container, 3 connecting, 4 connected. */
	const level = $derived.by(() => {
		if (cloudShell.running) return connect || reconnecting ? 3 : 4;
		if (!progress) return cloudShell.busy === 'start' ? 0 : 1;
		return { queued: 0, preparing: 1, booting: 2 }[progress.stage];
	});

	function stateOf(index: number, warn = false): StepState {
		if (index < level) return 'done';
		if (index > level) return 'pending';
		return warn ? 'warn' : 'active';
	}

	const steps = $derived.by((): Step[] => {
		const restarts = progress?.restarts ?? 0;
		const requesting = shell?.status !== 'starting' && !cloudShell.running;
		const prepareMs = now - (pickedUpAt ?? startedAt ?? now);

		let connectLabel = 'Connect the terminal';
		let connectDetail: string | null = null;
		if (level === 3) {
			if (reconnecting) {
				connectLabel = 'Reconnecting to the session';
				connectDetail = 'The connection dropped; the browser is retrying it.';
			} else if (connect?.step === 'terminal') connectLabel = 'Loading the terminal';
			else if (connect?.step === 'attach') connectLabel = 'Attaching to the session';
			else if (connect?.step === 'session') {
				connectLabel =
					connect.attempt > 1
						? `Opening a session (try ${connect.attempt} of ${retries + 1})`
						: 'Opening a session';
				connectDetail = connect.error ? `The last try failed: ${connect.error}` : null;
			}
		}

		return [
			{
				key: 'node',
				label:
					level > 0
						? `Picked up by ${nodeName}`
						: requesting
							? 'Asking for a shell'
							: `Waiting for ${nodeName} to pick up the start`,
				state: stateOf(0),
				since: startedAt
			},
			{
				key: 'prepare',
				label: level > 1 ? 'Home disk and image ready' : 'Prepare the home disk and image',
				state: stateOf(1),
				detail:
					level === 1
						? `Mounting the ${diskLabel(shell?.diskMb ?? 1024)} home disk and pulling ${image}.${
								prepareMs >= SLOW_PULL_MS
									? ' The first start on a node downloads the image, which can take a minute or two.'
									: ''
							}`
						: null,
				since: pickedUpAt ?? startedAt
			},
			{
				key: 'container',
				label: level > 2 ? 'Container running' : 'Start the container',
				state: stateOf(2, restarts > 0),
				detail:
					level === 2 && restarts > 0
						? `It exited and was restarted ${restarts} ${restarts === 1 ? 'time' : 'times'}; the start fails after ${progress?.restartLimit ?? 5}.`
						: null
			},
			{
				key: 'connect',
				label: level > 3 ? 'Terminal connected' : connectLabel,
				state: stateOf(3, Boolean(connect?.error) || reconnecting),
				detail: connectDetail
			}
		];
	});

	/** A warning about the node itself, which no step can finish without. */
	const nodeWarning = $derived.by(() => {
		if (!shell?.node || level > 2) return null;
		if (!shell.node.online)
			return `${shell.node.name} is offline, so the start cannot finish until it is back.`;
		const seen = progress?.nodeSeenAt ? Date.parse(progress.nodeSeenAt) : null;
		if (seen !== null && now - seen >= NODE_STALE_MS)
			return `${shell.node.name} last reported ${elapsed(now - seen)} ago. If it has gone offline, the start cannot finish.`;
		return null;
	});

	const total = $derived(startedAt !== null ? now - startedAt : null);

	function elapsed(ms: number): string {
		const seconds = Math.max(0, Math.floor(ms / 1_000));
		if (seconds < 60) return `${seconds} s`;
		const minutes = Math.floor(seconds / 60);
		return `${minutes} min ${String(seconds % 60).padStart(2, '0')} s`;
	}
</script>

<div class="flex w-full max-w-md flex-col gap-4 text-left" data-yoal-target="cloud-shell.progress">
	<ol class="flex flex-col gap-2.5" aria-label="Cloud shell start progress">
		{#each steps as step (step.key)}
			<li
				class="flex gap-2.5"
				aria-current={step.state === 'active' || step.state === 'warn' ? 'step' : undefined}
			>
				<span class="mt-px flex size-4 shrink-0 items-center justify-center">
					{#if step.state === 'done'}
						<CircleCheckIcon class="size-4 text-[#99cc99]" />
					{:else if step.state === 'active'}
						<Spinner class="size-3.5 text-[#e4e7eb]" />
					{:else if step.state === 'warn'}
						<TriangleAlertIcon class="size-4 text-[#ffcc66]" />
					{:else}
						<CircleIcon class="size-3.5 text-[#5c6370]" />
					{/if}
				</span>
				<div class="min-w-0 flex-1">
					<div class="flex items-baseline gap-2">
						<span
							class="text-sm {step.state === 'pending'
								? 'text-[#5c6370]'
								: step.state === 'done'
									? 'text-[#9aa1ab]'
									: 'text-[#e4e7eb]'}"
							aria-live={step.state === 'active' || step.state === 'warn' ? 'polite' : undefined}
						>
							{step.label}
						</span>
						{#if (step.state === 'active' || step.state === 'warn') && step.since}
							<span class="ml-auto shrink-0 text-xs text-[#5c6370] tabular-nums">
								{elapsed(now - step.since)}
							</span>
						{/if}
					</div>
					{#if step.detail}
						<p
							class="mt-0.5 text-xs leading-relaxed {step.state === 'warn'
								? 'text-[#ffcc66]'
								: 'text-[#9aa1ab]'}"
						>
							{step.detail}
						</p>
					{/if}
				</div>
			</li>
		{/each}
	</ol>

	{#if nodeWarning}
		<p class="flex gap-2 text-xs leading-relaxed text-[#ffcc66]">
			<TriangleAlertIcon class="mt-px size-3.5 shrink-0" />
			{nodeWarning}
		</p>
	{/if}

	{#if total !== null && level < 3}
		<p class="text-xs text-[#5c6370]">
			Started {elapsed(total)} ago on {nodeName}.{#if total >= VERY_SLOW_MS}
				A start that is not running after 10 minutes is stopped, with the reason.{/if}
		</p>
	{/if}
</div>
