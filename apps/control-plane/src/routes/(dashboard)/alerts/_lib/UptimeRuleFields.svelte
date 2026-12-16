<script lang="ts">
	/**
	 * An uptime rule's check (docs/ALERTS.md §9, D423): the URL and method, what counts as up
	 * (status codes, a body substring), the timeout, and where to probe from. The rule's
	 * "Evaluate every" is the probe interval; each location is one series.
	 */
	import {
		UPTIME_CONTROL_LOCATION,
		uptimeLimits,
		uptimeMethods,
		type UptimeCheck,
		type UptimeMethod
	} from '@yoal/contracts';
	import { createQuery } from '@tanstack/svelte-query';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { keys, listUptimeLocations } from './api.js';

	let {
		check,
		errorFor,
		onchange
	}: {
		check: UptimeCheck;
		errorFor: (path: string) => string | undefined;
		onchange: (next: UptimeCheck) => void;
	} = $props();

	const locations = createQuery(() => ({
		queryKey: keys.uptimeLocations,
		queryFn: ({ signal }) => listUptimeLocations(signal),
		staleTime: 60_000
	}));

	function set<K extends keyof UptimeCheck>(key: K, value: UptimeCheck[K]) {
		onchange({ ...check, [key]: value });
	}

	const statusText = $derived(check.expectedStatus.join(', '));

	function setStatuses(text: string) {
		const codes = text
			.split(/[\s,;]+/)
			.map((item) => Number(item.trim()))
			.filter((code) => Number.isInteger(code) && code >= 100 && code <= 599);
		set('expectedStatus', [...new Set(codes)].slice(0, 20));
	}

	function toggleLocation(location: string, on: boolean) {
		const next = on
			? [...new Set([...check.locations, location])]
			: check.locations.filter((item) => item !== location);
		set('locations', next.slice(0, uptimeLimits.maxLocations));
	}
</script>

<div class="grid gap-4">
	<div class="grid gap-2 sm:grid-cols-[auto_1fr]">
		<label class="block space-y-1.5">
			<span class="text-sm font-medium">Method</span>
			<NativeSelect.Root
				value={check.method}
				onchange={(event) => set('method', event.currentTarget.value as UptimeMethod)}
				aria-label="Method"
			>
				{#each uptimeMethods as method (method)}
					<NativeSelect.Option value={method}>{method}</NativeSelect.Option>
				{/each}
			</NativeSelect.Root>
		</label>
		<label class="block space-y-1.5">
			<span class="text-sm font-medium">URL</span>
			<Input
				type="url"
				class="font-mono text-xs"
				value={check.url}
				oninput={(event) => set('url', event.currentTarget.value)}
				placeholder="https://example.com/health"
				aria-invalid={errorFor('uptime.url') ? true : undefined}
				maxlength={2048}
			/>
		</label>
	</div>
	{#if errorFor('uptime.url') ?? errorFor('uptime')}
		<p class="-mt-2 text-xs text-destructive">{errorFor('uptime.url') ?? errorFor('uptime')}</p>
	{:else}
		<p class="-mt-2 text-xs text-muted-foreground">
			A public http(s) address. Private and internal addresses are refused, and redirects are not
			followed, so point it at the final URL.
		</p>
	{/if}

	<div class="grid gap-4 sm:grid-cols-3">
		<label class="block space-y-1.5">
			<span class="text-sm font-medium">Expected status</span>
			<Input
				class="font-mono text-xs"
				value={statusText}
				onchange={(event) => setStatuses(event.currentTarget.value)}
				placeholder="Any 2xx or 3xx"
				aria-invalid={errorFor('uptime.expectedStatus') ? true : undefined}
			/>
			<span class="block text-xs text-muted-foreground">Comma separated. Empty means 200–399.</span>
		</label>
		<label class="block space-y-1.5">
			<span class="text-sm font-medium">Body contains</span>
			<Input
				value={check.bodyContains}
				oninput={(event) => set('bodyContains', event.currentTarget.value)}
				placeholder="Optional text"
				maxlength={200}
				disabled={check.method === 'HEAD'}
			/>
			<span class="block text-xs text-muted-foreground"
				>Read from the first {uptimeLimits.bodyBytes / 1024} KiB.</span
			>
		</label>
		<label class="block space-y-1.5">
			<span class="text-sm font-medium">Timeout (seconds)</span>
			<Input
				type="number"
				min={1}
				max={60}
				class="w-28 tabular-nums"
				value={check.timeoutSeconds}
				oninput={(event) => set('timeoutSeconds', Number(event.currentTarget.value) || 10)}
				aria-invalid={errorFor('uptime.timeoutSeconds') ? true : undefined}
			/>
		</label>
	</div>

	<fieldset class="space-y-2">
		<legend class="text-sm font-medium">Probe from</legend>
		{#if locations.isPending}
			<Skeleton class="h-8 w-48" />
		{:else}
			{@const options = locations.data ?? [
				{ location: UPTIME_CONTROL_LOCATION, label: 'Control plane', available: true }
			]}
			<div class="grid gap-1.5 sm:grid-cols-2">
				{#each options as option (option.location)}
					<label
						class="flex items-start gap-2 rounded-md border px-3 py-2 text-sm {option.available
							? ''
							: 'opacity-60'}"
					>
						<Checkbox
							checked={check.locations.includes(option.location)}
							disabled={!option.available && !check.locations.includes(option.location)}
							onCheckedChange={(on) => toggleLocation(option.location, on === true)}
						/>
						<span class="min-w-0">
							<span class="block">{option.label}</span>
							{#if option.reason}<span class="block text-xs text-muted-foreground"
									>{option.reason}</span
								>{/if}
						</span>
					</label>
				{/each}
			</div>
		{/if}
		{#if errorFor('uptime.locations')}
			<p class="text-xs text-destructive">{errorFor('uptime.locations')}</p>
		{:else}
			<p class="text-xs text-muted-foreground">
				Each location is a separate series: the rule fires per location that fails, and a status
				page shows an outage when every location is down.
			</p>
		{/if}
	</fieldset>
</div>
