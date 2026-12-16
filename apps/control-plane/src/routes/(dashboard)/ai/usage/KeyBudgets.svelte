<script lang="ts">
	/**
	 * Spend against each key's budgets (today vs the daily budget, this month vs the monthly one,
	 * requests today vs the daily request budget) with a 30-day token trend and a link to the
	 * key's budget refusals in AI → Logs (docs/AI.md §7.5, D462). Days are UTC, the periods the
	 * gateway enforces budgets in.
	 */
	import { resolve } from '$app/paths';
	import WalletIcon from '@lucide/svelte/icons/wallet';
	import { Progress } from '#lib/components/ui/progress/index.js';
	import Panel from '../../_lib/Panel.svelte';
	import Sparkline from '../../settings/usage/Sparkline.svelte';
	import { compact } from '../_lib/ai.js';

	interface KeyInfo {
		id: string;
		name: string;
		start: string;
		revoked: boolean;
		dailyTokenBudget: number | null;
		monthlyTokenBudget: number | null;
		dailyRequestBudget: number | null;
	}

	interface KeySpend {
		keyId: string;
		dayTokens: number;
		monthTokens: number;
		dayRequests: number;
		dailyTokens: number[];
		dailyRequests: number[];
	}

	let {
		keys,
		budgets,
		keyId = ''
	}: {
		keys: KeyInfo[];
		budgets: { days: number[]; keys: KeySpend[] } | null;
		keyId?: string;
	} = $props();

	const meterTone = {
		ok: '',
		warn: '[&_[data-slot=progress-indicator]]:bg-warning',
		over: '[&_[data-slot=progress-indicator]]:bg-destructive'
	};

	function tone(percent: number): 'ok' | 'warn' | 'over' {
		if (percent >= 100) return 'over';
		if (percent >= 80) return 'warn';
		return 'ok';
	}

	const dayStrings = $derived(
		(budgets?.days ?? []).map((day) => new Date(day).toISOString().slice(0, 10))
	);

	const rows = $derived.by(() => {
		const spendByKey = new Map((budgets?.keys ?? []).map((spend) => [spend.keyId, spend]));
		return keys
			.filter((key) => !key.revoked && (!keyId || key.id === keyId))
			.map((key) => {
				const spend = spendByKey.get(key.id);
				const meters = [
					{
						label: 'Today',
						unit: 'tokens',
						used: spend?.dayTokens ?? 0,
						limit: key.dailyTokenBudget
					},
					{
						label: 'This month',
						unit: 'tokens',
						used: spend?.monthTokens ?? 0,
						limit: key.monthlyTokenBudget
					},
					{
						label: 'Requests today',
						unit: 'requests',
						used: spend?.dayRequests ?? 0,
						limit: key.dailyRequestBudget
					}
				]
					.filter(
						(meter): meter is typeof meter & { limit: number } =>
							meter.limit !== null && meter.limit > 0
					)
					.map((meter) => ({ ...meter, percent: (meter.used / meter.limit) * 100 }));
				const trend = dayStrings.map((day, index) => ({
					day,
					value: spend?.dailyTokens[index] ?? 0
				}));
				const used30 = trend.reduce((sum, point) => sum + point.value, 0);
				return { key, spend, meters, trend, used30 };
			})
			.filter((row) => row.meters.length > 0 || row.used30 > 0)
			.sort(
				(a, b) =>
					Math.max(0, ...b.meters.map((m) => m.percent)) -
						Math.max(0, ...a.meters.map((m) => m.percent)) || b.used30 - a.used30
			);
	});

	function refusalsHref(id: string): string {
		const query = `@ai.key:${id} @error.code:budget_exhausted`;
		return `${resolve('/(dashboard)/ai/logs')}?q=${encodeURIComponent(query)}&range=7d`;
	}
</script>

{#if rows.length > 0}
	<Panel title="Budgets" icon={WalletIcon} count={rows.length} flush>
		<ul class="divide-y">
			{#each rows as row (row.key.id)}
				<li
					class="grid gap-x-6 gap-y-3 px-4 py-3 md:grid-cols-[minmax(0,14rem)_auto_minmax(0,1fr)] md:items-center"
				>
					<div class="min-w-0">
						<p class="truncate font-mono text-sm">{row.key.name}</p>
						<p class="truncate text-xs text-muted-foreground">
							{row.key.start}… ·
							<a class="underline-offset-4 hover:underline" href={refusalsHref(row.key.id)}
								>Budget refusals</a
							>
						</p>
					</div>
					<div class="flex items-center gap-2">
						<Sparkline
							points={row.trend}
							format={(value) => `${compact(value)} tokens`}
							label="{row.key.name} tokens per day, last {row.trend.length} days"
						/>
						<span class="text-xs text-muted-foreground tabular-nums"
							>{compact(row.used30)} / 30 d</span
						>
					</div>
					{#if row.meters.length === 0}
						<p class="text-xs text-muted-foreground">
							No budget · {compact(row.spend?.dayTokens ?? 0)} tokens today
						</p>
					{:else}
						<div class="grid gap-3 sm:grid-cols-3">
							{#each row.meters as meter (meter.label)}
								{@const state = tone(meter.percent)}
								<div class="min-w-0 space-y-1">
									<p class="flex items-baseline justify-between gap-2 text-xs">
										<span class="text-muted-foreground">{meter.label}</span>
										<span
											class="tabular-nums {state === 'over'
												? 'font-medium text-destructive'
												: state === 'warn'
													? 'font-medium text-warning'
													: ''}">{compact(meter.used)} / {compact(meter.limit)}</span
										>
									</p>
									<Progress
										value={Math.min(100, meter.percent)}
										class="h-1.5 {meterTone[state]}"
										aria-label="{row.key.name}, {meter.label.toLowerCase()}: {meter.percent.toFixed(
											0
										)}% of the {meter.unit} budget"
									/>
								</div>
							{/each}
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	</Panel>
{/if}
