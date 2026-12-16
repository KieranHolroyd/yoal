<script lang="ts">
	/**
	 * The query half of an app error alert (D435): spike (an issue's events over the window) or
	 * regression (a resolved issue happened again), narrowed to one project, environment or level.
	 * Reports a new `app_errors` builder query and the mode up.
	 */
	import {
		errorIssueAlertModes,
		errorIssueAlertQuery,
		type BuilderSpec,
		type ErrorIssueAlertMode,
		type ErrorIssueAlertOptions,
		type PanelQuery
	} from '@yoal/contracts';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Label } from '#lib/components/ui/label/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';

	let {
		builder,
		options,
		projects,
		error,
		onchange
	}: {
		builder: BuilderSpec;
		options: ErrorIssueAlertOptions | undefined;
		/** Project id → name, from the telemetry schema. */
		projects: Record<string, string>;
		error?: string;
		onchange: (query: PanelQuery, options: ErrorIssueAlertOptions) => void;
	} = $props();

	const MODES: Record<ErrorIssueAlertMode, { label: string; help: string }> = {
		spike: {
			label: 'Spike',
			help: 'One series per issue: its events over the window. Counts are hourly, so the hours at the edges of the window are prorated.'
		},
		regression: {
			label: 'Regression',
			help: 'One series per issue that regressed (a resolved issue happened again) within the window.'
		}
	};
	const LEVELS = ['fatal', 'error', 'warning', 'info', 'debug'] as const;

	const mode = $derived(options?.mode ?? 'spike');
	const filter = (field: string) => {
		const value = builder.filters.find((item) => item.field === field)?.value;
		return typeof value === 'string' ? value : '';
	};
	const projectId = $derived(filter('project_id'));
	const environment = $derived(filter('environment'));
	const level = $derived(filter('level'));

	function update(next: {
		mode?: ErrorIssueAlertMode;
		projectId?: string;
		environment?: string;
		level?: string;
	}) {
		const nextMode = next.mode ?? mode;
		onchange(
			errorIssueAlertQuery(nextMode, {
				projectId: next.projectId ?? projectId,
				environment: (next.environment ?? environment).trim(),
				level: next.level ?? level
			}),
			{ mode: nextMode }
		);
	}
</script>

<div class="grid gap-4">
	<fieldset class="space-y-1.5">
		<legend class="mb-1 text-sm font-medium">Fire on</legend>
		<div class="inline-flex w-fit rounded-lg bg-muted p-0.5" role="radiogroup">
			{#each errorIssueAlertModes as option (option)}
				<button
					type="button"
					role="radio"
					aria-checked={mode === option}
					class="rounded-md px-3 py-1 text-xs font-medium {mode === option
						? 'bg-background shadow-xs'
						: 'text-muted-foreground hover:text-foreground'}"
					onclick={() => update({ mode: option })}>{MODES[option].label}</button
				>
			{/each}
		</div>
		<p class="text-xs text-muted-foreground">{MODES[mode].help}</p>
	</fieldset>
	<div class="grid gap-3 sm:grid-cols-3">
		<div class="space-y-1.5">
			<Label for="error-rule-project">Project</Label>
			<NativeSelect.Root
				id="error-rule-project"
				value={projectId}
				class="w-full"
				onchange={(event: Event) =>
					update({ projectId: (event.currentTarget as HTMLSelectElement).value })}
			>
				<NativeSelect.Option value="">Any project or target</NativeSelect.Option>
				{#each Object.entries(projects) as [id, name] (id)}
					<NativeSelect.Option value={id}>{name}</NativeSelect.Option>
				{/each}
			</NativeSelect.Root>
		</div>
		<div class="space-y-1.5">
			<Label for="error-rule-environment">Environment</Label>
			<Input
				id="error-rule-environment"
				value={environment}
				placeholder="Any"
				maxlength={40}
				onchange={(event: Event) =>
					update({ environment: (event.currentTarget as HTMLInputElement).value })}
			/>
		</div>
		<div class="space-y-1.5">
			<Label for="error-rule-level">Level</Label>
			<NativeSelect.Root
				id="error-rule-level"
				value={level}
				class="w-full"
				onchange={(event: Event) =>
					update({ level: (event.currentTarget as HTMLSelectElement).value })}
			>
				<NativeSelect.Option value="">Any level</NativeSelect.Option>
				{#each LEVELS as item (item)}
					<NativeSelect.Option value={item}>{item}</NativeSelect.Option>
				{/each}
			</NativeSelect.Root>
		</div>
	</div>
	{#if error}<p class="text-xs text-destructive">{error}</p>{/if}
</div>
