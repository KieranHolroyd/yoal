<script lang="ts">
	/**
	 * Create or edit a cron schedule (docs/CRON.md §3, §8). The form builds the REST payload in
	 * state; on edit only the fields that changed are sent, so an untouched schedule keeps its
	 * `@every` anchor and next run, and untouched headers keep their sealed values.
	 */
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import XIcon from '@lucide/svelte/icons/x';
	import { toast } from '#lib/inbox/toast.js';
	import {
		cronLimits,
		localParts,
		parseSchedule,
		upcomingScheduleTimes,
		type CronScheduleView,
		type CronTargetType
	} from '@yoal/contracts';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { errorText } from '#lib/query.js';
	import { CronApiError, TARGET_LABEL, createSchedule, updateSchedule } from './cron-api.js';
	import { cronFormErrors, type CronFormField } from './field-errors.js';
	import type { CronChoices } from './types.js';

	let {
		schedule = null,
		choices
	}: {
		/** The schedule being edited; null to create one. */
		schedule?: CronScheduleView | null;
		choices: CronChoices;
	} = $props();

	// The form is seeded once from the schedule it opened with; later prop changes are ignored.
	// svelte-ignore state_referenced_locally
	const editing = schedule;
	const target = (editing?.target ?? {}) as Record<string, unknown>;
	// Separate returns keep each resolve() result checked on its own; a ternary of two overflows TS.
	function cancelPath(): string {
		if (editing) return resolve('/(dashboard)/cron/[name]', { name: editing.name });
		return resolve('/(dashboard)/cron');
	}
	const cancelHref = cancelPath();
	const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);

	type HeaderRow = { name: string; value: string };
	type ArgKind = 'string' | 'number' | 'boolean' | 'null';
	type ArgRow = { kind: ArgKind; value: string };

	const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
	const TYPES: CronTargetType[] = ['http', 'database', 'queue', 'function', 'app', 'job'];
	const TYPE_BLURB: Record<CronTargetType, string> = {
		http: 'A public URL, from the control plane',
		database: 'A function or procedure on a managed database',
		queue: 'A message on a managed broker queue',
		function: 'A request to a function, or one of its crons',
		app: "A private request to a process or container app's own port",
		job: 'One of a project’s jobs'
	};
	const PRESETS = [
		{ label: 'Every 5 min', value: '*/5 * * * *' },
		{ label: 'Hourly', value: '@hourly' },
		{ label: 'Daily 09:00', value: '0 9 * * *' },
		{ label: 'Weekdays 09:00', value: '0 9 * * 1-5' },
		{ label: 'Every 15 min (from save)', value: '@every 15m' }
	];

	const supported =
		(Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.(
			'timeZone'
		) ?? [];
	const zones = ['UTC', ...supported.filter((zone) => zone !== 'UTC')];
	if (editing && !zones.includes(editing.timezone)) zones.push(editing.timezone);

	// ---------------------------------------------------------------- state

	let name = $state(editing?.name ?? '');
	let description = $state(editing?.description ?? '');
	let expression = $state(editing?.schedule ?? '*/5 * * * *');
	let timezone = $state(editing?.timezone ?? 'UTC');
	let targetType = $state<CronTargetType>(editing?.targetType ?? 'http');

	// http, function and app requests
	let url = $state(str(target.url));
	let method = $state(str(target.method, 'POST'));
	let path = $state(str(target.path, '/'));
	let body = $state(str(target.body));
	const existingHeaders = Array.isArray(target.headerNames) ? (target.headerNames as string[]) : [];
	/** Edit only: keep the sealed headers as they are, or replace all of them. */
	let headersMode = $state<'keep' | 'replace'>(existingHeaders.length > 0 ? 'keep' : 'replace');
	let headers = $state<HeaderRow[]>([]);
	const initialStatuses = target.successStatuses;
	let statusesMode = $state<'2xx' | '2xx-3xx' | 'custom'>(
		Array.isArray(initialStatuses) ? 'custom' : initialStatuses === '2xx-3xx' ? '2xx-3xx' : '2xx'
	);
	let customStatuses = $state(
		Array.isArray(initialStatuses) ? (initialStatuses as number[]).join(', ') : '200, 204'
	);
	let sign = $state(target.sign === true);

	// database
	// svelte-ignore state_referenced_locally
	let database = $state(str(target.database, choices.databases[0]?.name ?? ''));
	let fn = $state(str(target.function));
	let args = $state<ArgRow[]>(
		Array.isArray(target.args)
			? (target.args as unknown[]).map((value) =>
					value === null
						? { kind: 'null' as const, value: '' }
						: {
								kind: (typeof value === 'number'
									? 'number'
									: typeof value === 'boolean'
										? 'boolean'
										: 'string') as ArgKind,
								value: String(value)
							}
				)
			: []
	);
	let mode = $state(str(target.mode, 'select'));
	let role = $state(str(target.role));

	// queue
	// svelte-ignore state_referenced_locally
	let broker = $state(str(target.broker, choices.brokers[0]?.name ?? ''));
	let queue = $state(str(target.queue));
	// svelte-ignore state_referenced_locally
	let queueBody = $state(
		targetType === 'queue' ? str(target.body, '{}') : '{"at":"{{scheduledTime}}"}'
	);
	let contentType = $state(str(target.contentType, 'json'));
	let delaySeconds = $state(
		String(typeof target.delaySeconds === 'number' ? target.delaySeconds : 0)
	);

	// function, app and job
	let project = $state(str(target.project));
	let functionKind = $state<'request' | 'cron'>(
		typeof target.cron === 'string' ? 'cron' : 'request'
	);
	let functionCron = $state(str(target.cron));
	let job = $state(str(target.job));

	// behaviour
	let timeoutSeconds = $state(String(editing?.timeoutSeconds ?? 30));
	let maxRetries = $state(String(editing?.maxRetries ?? 0));
	let retryOn = $state<string>(editing?.retryOn ?? 'transient');
	let concurrency = $state<string>(editing?.concurrency ?? 'forbid');
	let catchUp = $state<string>(editing?.catchUp ?? 'none');
	let pauseAfter = $state(editing?.pauseAfterFailures ? String(editing.pauseAfterFailures) : '');
	let storeResponse = $state(editing?.storeResponse ?? true);
	let allowPrivate = $state(editing?.allowPrivateNetwork ?? false);
	let enabled = $state(editing?.enabled ?? true);
	let runAs = $state(editing ? 'keep' : 'creator');

	let pending = $state(false);
	let failure = $state('');
	/** Errors under their fields, from the server's issues (D374); cleared on the next submit. */
	let fieldErrors = $state<Partial<Record<CronFormField, string>>>({});
	const invalid = (field: CronFormField) => (fieldErrors[field] ? true : undefined);
	let secret = $state<string | null>(null);
	let savedName = $state('');

	// ---------------------------------------------------------------- derived

	const functionProjects = $derived(choices.projects.filter((item) => item.runtime === 'function'));
	const appProjects = $derived(
		choices.projects.filter((item) => item.runtime === 'process' || item.runtime === 'container')
	);
	const selectedProject = $derived(choices.projects.find((item) => item.slug === project) ?? null);
	const databaseEngine = $derived(
		choices.databases.find((item) => item.name === database)?.engine ?? 'postgres'
	);
	const hasBody = $derived(method !== 'GET' && method !== 'HEAD');
	const maxTimeout = $derived(
		targetType === 'database' ? cronLimits.maxTimeoutSeconds : cronLimits.maxRequestTimeoutSeconds
	);
	const requestTarget = $derived(
		targetType === 'http' ||
			targetType === 'app' ||
			(targetType === 'function' && functionKind === 'request')
	);
	/** Headers kept as stored: an edit of a target that already had them, left alone. */
	const keepHeaders = $derived(
		editing !== null &&
			editing.targetType === targetType &&
			existingHeaders.length > 0 &&
			headersMode === 'keep'
	);

	const preview = $derived.by(() => {
		try {
			const parsed = parseSchedule(expression);
			const times = upcomingScheduleTimes(parsed, Date.now(), 5, {
				timeZone: timezone,
				anchor: Date.now()
			});
			return { kind: parsed.kind, times, error: null as string | null };
		} catch (error) {
			return { kind: null, times: [] as number[], error: errorText(error) };
		}
	});

	function local(time: number, zone: string): string {
		const parts = localParts(time, zone);
		const day = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
		const label = day.toLocaleDateString('en-GB', {
			weekday: 'short',
			day: 'numeric',
			month: 'short',
			timeZone: 'UTC'
		});
		return `${label} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
	}

	// ---------------------------------------------------------------- payload

	function headerPayload(): { headers?: Record<string, string> } {
		if (keepHeaders) return {};
		const rows = headers.filter((row) => row.name.trim());
		if (rows.length === 0) return editing && existingHeaders.length > 0 ? { headers: {} } : {};
		return { headers: Object.fromEntries(rows.map((row) => [row.name.trim(), row.value])) };
	}

	function statusPayload(): string | number[] {
		if (statusesMode !== 'custom') return statusesMode;
		return customStatuses
			.split(/[\s,]+/)
			.filter(Boolean)
			.map(Number);
	}

	function argValue(row: ArgRow): string | number | boolean | null {
		if (row.kind === 'null') return null;
		if (row.kind === 'number') return Number(row.value);
		if (row.kind === 'boolean') return row.value === 'true';
		return row.value;
	}

	function buildTarget(): Record<string, unknown> {
		const request = () => ({
			method,
			...headerPayload(),
			...(hasBody && body ? { body } : {}),
			successStatuses: statusPayload()
		});
		switch (targetType) {
			case 'http':
				return { type: 'http', url: url.trim(), ...request(), sign };
			case 'database':
				return {
					type: 'database',
					database,
					function: fn.trim(),
					args: args.map(argValue),
					mode,
					...(role.trim() && databaseEngine === 'postgres' ? { role: role.trim() } : {})
				};
			case 'queue':
				return {
					type: 'queue',
					broker,
					queue: queue.trim(),
					body: queueBody,
					contentType,
					...(Number(delaySeconds) > 0 ? { delaySeconds: Number(delaySeconds) } : {})
				};
			case 'function':
				return functionKind === 'cron'
					? { type: 'function', project, cron: functionCron }
					: { type: 'function', project, path: path.trim() || '/', ...request() };
			case 'app':
				return { type: 'app', project, path: path.trim() || '/', ...request() };
			case 'job':
				return { type: 'job', project, job };
		}
	}

	function buildPayload(): Record<string, unknown> {
		return {
			description: description.trim() || (editing ? null : undefined),
			schedule: expression.trim(),
			timezone,
			target: buildTarget(),
			timeoutSeconds: Number(timeoutSeconds),
			maxRetries: Number(maxRetries),
			retryOn,
			concurrency,
			catchUp,
			pauseAfterFailures: pauseAfter ? Number(pauseAfter) : null,
			storeResponse,
			...(choices.platformAdmin
				? { allowPrivateNetwork: targetType === 'http' && allowPrivate }
				: {}),
			enabled
		};
	}

	// Snapshot of what the schedule looked like when the form opened, to send only what changed.
	const initialByKey: Record<string, string> = editing
		? Object.fromEntries(
				Object.entries(buildPayload()).map(([key, value]) => [key, JSON.stringify(value)])
			)
		: {};

	function runAsPayload(): unknown {
		if (runAs === 'keep') return undefined;
		if (runAs === 'creator') return 'creator';
		return { serviceAccount: runAs.slice('sa:'.length) };
	}

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		failure = '';
		fieldErrors = {};
		if (preview.error) {
			// Shown under the expression already; the alert only points at it.
			fieldErrors = { schedule: preview.error };
			failure = 'Check the highlighted fields.';
			return;
		}
		const payload = buildPayload();
		const runAsValue = runAsPayload();
		pending = true;
		try {
			let saved;
			if (editing) {
				const changed = Object.fromEntries(
					Object.entries(payload).filter(
						([key, value]) => value !== undefined && JSON.stringify(value) !== initialByKey[key]
					)
				);
				if (runAsValue !== undefined) changed.runAs = runAsValue;
				if (Object.keys(changed).length === 0) {
					toast.info('Nothing changed.');
					await goto(resolve('/(dashboard)/cron/[name]', { name: editing.name }));
					return;
				}
				saved = await updateSchedule(editing.name, changed);
			} else {
				const input = Object.fromEntries(
					Object.entries({ ...payload, name: name.trim(), runAs: runAsValue }).filter(
						([, value]) => value !== undefined
					)
				);
				saved = await createSchedule(input);
			}
			savedName = saved.name;
			if (saved.signingSecret) {
				secret = saved.signingSecret;
				return;
			}
			toast.success(editing ? `Saved ${saved.name}` : `Created ${saved.name}`);
			await goto(resolve('/(dashboard)/cron/[name]', { name: saved.name }));
		} catch (error) {
			const sorted = cronFormErrors(
				errorText(error),
				error instanceof CronApiError ? error.issues : []
			);
			fieldErrors = sorted.fields;
			failure = sorted.message ?? errorText(error);
		} finally {
			pending = false;
		}
	}

	async function closeSecret() {
		secret = null;
		toast.success(editing ? `Saved ${savedName}` : `Created ${savedName}`);
		await goto(resolve('/(dashboard)/cron/[name]', { name: savedName }));
	}

	function setType(type: CronTargetType) {
		targetType = type;
		if (
			(type === 'function' && !functionProjects.some((item) => item.slug === project)) ||
			((type === 'app' || type === 'job') && !appProjects.some((item) => item.slug === project))
		)
			project = (type === 'function' ? functionProjects : appProjects)[0]?.slug ?? '';
		if (type === 'database' && Number(timeoutSeconds) < 60 && !editing) timeoutSeconds = '300';
	}
</script>

<form class="space-y-6" onsubmit={submit} novalidate>
	{#if failure}
		<Alert.Root variant="destructive">
			<CircleAlertIcon />
			<Alert.Title
				>{editing ? 'Could not save the schedule' : 'Could not create the schedule'}</Alert.Title
			>
			<Alert.Description>{failure}</Alert.Description>
		</Alert.Root>
	{/if}

	<Card.Root>
		<Card.Header>
			<Card.Title>Schedule</Card.Title>
			<Card.Description
				>When it runs. Five cron fields, a nickname, an interval or a one-off time.</Card.Description
			>
		</Card.Header>
		<Card.Content>
			<Field.Group>
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field data-invalid={invalid('name')}>
						<Field.Label for="cron-name">Name</Field.Label>
						{#if editing}
							<Input id="cron-name" value={editing.name} disabled class="font-mono text-sm" />
						{:else}
							<Input
								id="cron-name"
								aria-invalid={invalid('name')}
								bind:value={name}
								required
								maxlength={63}
								placeholder="nightly-rollup"
								autocapitalize="off"
								spellcheck="false"
								autocomplete="off"
								class="font-mono text-sm"
							/>
							<Field.Description
								>Lowercase letters, digits and single hyphens. It can't be changed later.</Field.Description
							>
						{/if}
						{#if fieldErrors['name']}<Field.Error>{fieldErrors['name']}</Field.Error>{/if}
					</Field.Field>
					<Field.Field data-invalid={invalid('description')}>
						<Field.Label for="cron-description">
							Description <span class="font-normal text-muted-foreground">optional</span>
						</Field.Label>
						<Input
							id="cron-description"
							aria-invalid={invalid('description')}
							bind:value={description}
							maxlength={500}
							placeholder="Refreshes the stats tables"
						/>
						{#if fieldErrors['description']}<Field.Error>{fieldErrors['description']}</Field.Error
							>{/if}
					</Field.Field>
				</div>

				<div class="grid gap-4 sm:grid-cols-[1fr_16rem]">
					<Field.Field data-invalid={preview.error || fieldErrors.schedule ? true : undefined}>
						<Field.Label for="cron-expression">Expression</Field.Label>
						<Input
							id="cron-expression"
							bind:value={expression}
							required
							maxlength={120}
							placeholder="*/5 * * * *"
							autocomplete="off"
							spellcheck="false"
							class="font-mono text-sm"
							aria-invalid={preview.error || fieldErrors.schedule ? 'true' : undefined}
						/>
						<div class="flex flex-wrap gap-1.5">
							{#each PRESETS as preset (preset.value)}
								<Button
									type="button"
									variant="outline"
									size="xs"
									onclick={() => (expression = preset.value)}>{preset.label}</Button
								>
							{/each}
						</div>
						<!-- The live preview below already says what is wrong while typing. -->
						{#if fieldErrors.schedule && fieldErrors.schedule !== preview.error}
							<Field.Error>{fieldErrors.schedule}</Field.Error>
						{/if}
					</Field.Field>
					<Field.Field data-invalid={invalid('timezone')}>
						<Field.Label for="cron-timezone">Time zone</Field.Label>
						<NativeSelect.Root
							id="cron-timezone"
							aria-invalid={invalid('timezone')}
							bind:value={timezone}
							class="w-full"
						>
							{#each zones as zone (zone)}
								<NativeSelect.Option value={zone}>{zone}</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
						<Field.Description
							>Fields match this zone's wall clock. <code class="font-mono">@every</code> ignores it.</Field.Description
						>
						{#if fieldErrors['timezone']}<Field.Error>{fieldErrors['timezone']}</Field.Error>{/if}
					</Field.Field>
				</div>

				<div class="rounded-lg border bg-muted/30 p-3" aria-live="polite">
					{#if preview.error}
						<p class="text-sm text-destructive">{preview.error}</p>
					{:else if preview.times.length === 0}
						<p class="text-sm text-muted-foreground">This never runs again.</p>
					{:else}
						<p class="mb-2 text-xs font-medium text-muted-foreground">
							Next {preview.times.length === 1 ? 'run' : `${preview.times.length} runs`}
							{#if preview.kind === 'every'}· counted from when you save{/if}
						</p>
						<ul class="grid gap-1 font-mono text-xs sm:grid-cols-2">
							{#each preview.times as time (time)}
								<li class="flex justify-between gap-4">
									<span>{local(time, timezone)} {timezone === 'UTC' ? 'UTC' : ''}</span>
									{#if timezone !== 'UTC'}<span class="text-muted-foreground"
											>{local(time, 'UTC')} UTC</span
										>{/if}
								</li>
							{/each}
						</ul>
					{/if}
				</div>
			</Field.Group>
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Target</Card.Title>
			<Card.Description>What each run calls.</Card.Description>
		</Card.Header>
		<Card.Content>
			<Field.Group>
				<div class="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Target type">
					{#each TYPES as type (type)}
						<button
							type="button"
							role="radio"
							aria-checked={targetType === type}
							onclick={() => setType(type)}
							class="rounded-lg border p-3 text-left transition-colors hover:bg-muted/50 {targetType ===
							type
								? 'border-primary bg-primary/5 ring-1 ring-primary'
								: ''}"
						>
							<span class="text-sm font-medium">{TARGET_LABEL[type]}</span>
							<span class="block text-xs text-muted-foreground">{TYPE_BLURB[type]}</span>
						</button>
					{/each}
				</div>

				{#if targetType === 'http'}
					<div class="grid gap-4 sm:grid-cols-[8rem_1fr]">
						{@render methodSelect('cron-http-method')}
						<Field.Field data-invalid={invalid('target.url')}>
							<Field.Label for="cron-url">URL</Field.Label>
							<Input
								id="cron-url"
								aria-invalid={invalid('target.url')}
								bind:value={url}
								required
								type="url"
								placeholder="https://example.com/cron/cleanup"
								class="font-mono text-sm"
							/>
							<Field.Description>
								{#if allowPrivate}Private networks and plain http are allowed for this schedule.{:else}Public
									https only. The address is checked on every run.{/if}
							</Field.Description>
							{#if fieldErrors['target.url']}<Field.Error>{fieldErrors['target.url']}</Field.Error
								>{/if}
						</Field.Field>
					</div>
				{:else if targetType === 'database'}
					{#if choices.databases.length === 0}
						<p class="text-sm text-muted-foreground">
							No PostgreSQL, MySQL or MariaDB databases you can read.
						</p>
					{:else}
						<div class="grid gap-4 sm:grid-cols-3">
							<Field.Field data-invalid={invalid('target.database')}>
								<Field.Label for="cron-database">Database</Field.Label>
								<NativeSelect.Root
									id="cron-database"
									aria-invalid={invalid('target.database')}
									bind:value={database}
									class="w-full"
								>
									{#each choices.databases as item (item.name)}
										<NativeSelect.Option value={item.name}
											>{item.name} ({item.engine})</NativeSelect.Option
										>
									{/each}
								</NativeSelect.Root>
								{#if fieldErrors['target.database']}<Field.Error
										>{fieldErrors['target.database']}</Field.Error
									>{/if}
							</Field.Field>
							<Field.Field data-invalid={invalid('target.function')}>
								<Field.Label for="cron-function">Function</Field.Label>
								<Input
									id="cron-function"
									aria-invalid={invalid('target.function')}
									bind:value={fn}
									required
									placeholder="public.refresh_stats"
									class="font-mono text-sm"
									autocomplete="off"
									spellcheck="false"
								/>
								{#if fieldErrors['target.function']}<Field.Error
										>{fieldErrors['target.function']}</Field.Error
									>{/if}
							</Field.Field>
							<Field.Field data-invalid={invalid('target.mode')}>
								<Field.Label for="cron-mode">Call as</Field.Label>
								<NativeSelect.Root
									id="cron-mode"
									aria-invalid={invalid('target.mode')}
									bind:value={mode}
									class="w-full"
								>
									<NativeSelect.Option value="select">SELECT fn(…)</NativeSelect.Option>
									<NativeSelect.Option value="call">CALL proc(…)</NativeSelect.Option>
								</NativeSelect.Root>
								{#if fieldErrors['target.mode']}<Field.Error
										>{fieldErrors['target.mode']}</Field.Error
									>{/if}
							</Field.Field>
						</div>
						<Field.Set>
							<Field.Legend variant="label">Arguments</Field.Legend>
							<Field.Description
								>Bound as parameters, never pasted into SQL. At most {cronLimits.databaseArgs}.</Field.Description
							>
							{#each args as arg, index (index)}
								<div class="flex gap-2">
									<NativeSelect.Root
										bind:value={arg.kind}
										class="w-32"
										aria-label="Argument {index + 1} type"
									>
										<NativeSelect.Option value="string">text</NativeSelect.Option>
										<NativeSelect.Option value="number">number</NativeSelect.Option>
										<NativeSelect.Option value="boolean">boolean</NativeSelect.Option>
										<NativeSelect.Option value="null">null</NativeSelect.Option>
									</NativeSelect.Root>
									{#if arg.kind === 'boolean'}
										<NativeSelect.Root
											bind:value={arg.value}
											class="flex-1"
											aria-label="Argument {index + 1}"
										>
											<NativeSelect.Option value="true">true</NativeSelect.Option>
											<NativeSelect.Option value="false">false</NativeSelect.Option>
										</NativeSelect.Root>
									{:else if arg.kind === 'null'}
										<Input
											value="NULL"
											disabled
											class="flex-1 font-mono text-sm"
											aria-label="Argument {index + 1}"
										/>
									{:else}
										<Input
											bind:value={arg.value}
											type={arg.kind === 'number' ? 'number' : 'text'}
											class="flex-1 font-mono text-sm"
											aria-label="Argument {index + 1}"
										/>
									{/if}
									<Button
										type="button"
										variant="ghost"
										size="icon"
										aria-label="Remove argument {index + 1}"
										onclick={() => (args = args.filter((_, i) => i !== index))}
									>
										<XIcon />
									</Button>
								</div>
							{/each}
							{#if args.length < cronLimits.databaseArgs}
								<div>
									<Button
										type="button"
										variant="outline"
										size="sm"
										onclick={() => (args = [...args, { kind: 'string', value: '' }])}
									>
										<PlusIcon />Add argument
									</Button>
								</div>
							{/if}
						</Field.Set>
						{#if databaseEngine === 'postgres'}
							<Field.Field data-invalid={invalid('target.role')}>
								<Field.Label for="cron-role"
									>Run as role <span class="font-normal text-muted-foreground">optional</span
									></Field.Label
								>
								<Input
									id="cron-role"
									aria-invalid={invalid('target.role')}
									bind:value={role}
									placeholder="reporting"
									class="max-w-xs font-mono text-sm"
									autocomplete="off"
								/>
								<Field.Description
									><code class="font-mono">SET LOCAL ROLE</code> to a role the owner is a member of, for
									less than owner rights.</Field.Description
								>
								{#if fieldErrors['target.role']}<Field.Error
										>{fieldErrors['target.role']}</Field.Error
									>{/if}
							</Field.Field>
						{/if}
					{/if}
				{:else if targetType === 'queue'}
					{#if choices.brokers.length === 0}
						<p class="text-sm text-muted-foreground">No queue brokers you can read.</p>
					{:else}
						<div class="grid gap-4 sm:grid-cols-3">
							<Field.Field data-invalid={invalid('target.broker')}>
								<Field.Label for="cron-broker">Broker</Field.Label>
								<NativeSelect.Root
									id="cron-broker"
									aria-invalid={invalid('target.broker')}
									bind:value={broker}
									class="w-full"
								>
									{#each choices.brokers as item (item.name)}
										<NativeSelect.Option value={item.name}>{item.name}</NativeSelect.Option>
									{/each}
								</NativeSelect.Root>
								{#if fieldErrors['target.broker']}<Field.Error
										>{fieldErrors['target.broker']}</Field.Error
									>{/if}
							</Field.Field>
							<Field.Field data-invalid={invalid('target.queue')}>
								<Field.Label for="cron-queue">Queue</Field.Label>
								<Input
									id="cron-queue"
									aria-invalid={invalid('target.queue')}
									bind:value={queue}
									required
									placeholder="rollups"
									class="font-mono text-sm"
									autocomplete="off"
								/>
								{#if fieldErrors['target.queue']}<Field.Error
										>{fieldErrors['target.queue']}</Field.Error
									>{/if}
							</Field.Field>
							<Field.Field data-invalid={invalid('target.delaySeconds')}>
								<Field.Label for="cron-delay">Delay</Field.Label>
								<InputGroup.Root>
									<InputGroup.Input
										id="cron-delay"
										aria-invalid={invalid('target.delaySeconds')}
										type="number"
										min={0}
										max={43200}
										bind:value={delaySeconds}
										class="font-mono text-sm"
									/>
									<InputGroup.Addon align="inline-end"
										><InputGroup.Text class="font-mono text-xs">s</InputGroup.Text
										></InputGroup.Addon
									>
								</InputGroup.Root>
								{#if fieldErrors['target.delaySeconds']}<Field.Error
										>{fieldErrors['target.delaySeconds']}</Field.Error
									>{/if}
							</Field.Field>
						</div>
						<Field.Field data-invalid={invalid('target.body')}>
							<div class="flex items-center justify-between gap-2">
								<Field.Label for="cron-queue-body">Message</Field.Label>
								<NativeSelect.Root bind:value={contentType} class="w-28" aria-label="Content type">
									<NativeSelect.Option value="json">JSON</NativeSelect.Option>
									<NativeSelect.Option value="text">Text</NativeSelect.Option>
								</NativeSelect.Root>
							</div>
							<Textarea
								id="cron-queue-body"
								aria-invalid={invalid('target.body')}
								bind:value={queueBody}
								rows={4}
								class="font-mono text-sm"
							/>
							{@render templateHint()}
							{#if fieldErrors['target.body']}<Field.Error>{fieldErrors['target.body']}</Field.Error
								>{/if}
						</Field.Field>
					{/if}
				{:else}
					{@const projects = targetType === 'function' ? functionProjects : appProjects}
					{#if projects.length === 0}
						<p class="text-sm text-muted-foreground">
							{targetType === 'function'
								? 'No function projects you can read.'
								: 'No process or container projects you can read.'}
						</p>
					{:else}
						<div class="grid gap-4 sm:grid-cols-2">
							<Field.Field data-invalid={invalid('target.project')}>
								<Field.Label for="cron-project">Project</Field.Label>
								<NativeSelect.Root
									id="cron-project"
									aria-invalid={invalid('target.project')}
									bind:value={project}
									class="w-full"
								>
									<NativeSelect.Option value="" disabled>Choose a project</NativeSelect.Option>
									{#each projects as item (item.slug)}
										<NativeSelect.Option value={item.slug}
											>{item.name} ({item.runtime})</NativeSelect.Option
										>
									{/each}
								</NativeSelect.Root>
								{#if fieldErrors['target.project']}<Field.Error
										>{fieldErrors['target.project']}</Field.Error
									>{/if}
							</Field.Field>
							{#if targetType === 'function'}
								<Field.Field>
									<Field.Label for="cron-function-kind">Call</Field.Label>
									<NativeSelect.Root
										id="cron-function-kind"
										bind:value={functionKind}
										class="w-full"
									>
										<NativeSelect.Option value="request">A request to a path</NativeSelect.Option>
										<NativeSelect.Option
											value="cron"
											disabled={(selectedProject?.crons.length ?? 0) === 0}
											>One of its declared crons</NativeSelect.Option
										>
									</NativeSelect.Root>
								</Field.Field>
							{:else if targetType === 'job'}
								<Field.Field data-invalid={invalid('target.job')}>
									<Field.Label for="cron-job">Job</Field.Label>
									<NativeSelect.Root
										id="cron-job"
										aria-invalid={invalid('target.job')}
										bind:value={job}
										class="w-full"
									>
										<NativeSelect.Option value="" disabled
											>{(selectedProject?.jobs.length ?? 0) === 0
												? 'No jobs in this project'
												: 'Choose a job'}</NativeSelect.Option
										>
										{#each selectedProject?.jobs ?? [] as item (item)}
											<NativeSelect.Option value={item}>{item}</NativeSelect.Option>
										{/each}
									</NativeSelect.Root>
									{#if fieldErrors['target.job']}<Field.Error
											>{fieldErrors['target.job']}</Field.Error
										>{/if}
								</Field.Field>
							{/if}
						</div>
						{#if targetType === 'function' && functionKind === 'cron'}
							<Field.Field data-invalid={invalid('target.cron')}>
								<Field.Label for="cron-function-cron">Cron</Field.Label>
								<NativeSelect.Root
									id="cron-function-cron"
									aria-invalid={invalid('target.cron')}
									bind:value={functionCron}
									class="max-w-xs font-mono"
								>
									<NativeSelect.Option value="" disabled>Choose a cron</NativeSelect.Option>
									{#each selectedProject?.crons ?? [] as item (item)}
										<NativeSelect.Option value={item}>{item}</NativeSelect.Option>
									{/each}
								</NativeSelect.Root>
								<Field.Description
									>The handler sees it as <code class="font-mono">controller.cron</code
									>.</Field.Description
								>
								{#if fieldErrors['target.cron']}<Field.Error
										>{fieldErrors['target.cron']}</Field.Error
									>{/if}
							</Field.Field>
						{:else if targetType !== 'job'}
							<div class="grid gap-4 sm:grid-cols-[8rem_1fr]">
								{@render methodSelect('cron-request-method')}
								<Field.Field data-invalid={invalid('target.path')}>
									<Field.Label for="cron-path">Path</Field.Label>
									<Input
										id="cron-path"
										aria-invalid={invalid('target.path')}
										bind:value={path}
										placeholder="/internal/cron/rollup"
										class="font-mono text-sm"
										autocomplete="off"
									/>
									<Field.Description
										>Sent on its node, straight to the {targetType === 'app' ? 'app' : 'function'}:
										no public route or access rule is needed.</Field.Description
									>
									{#if fieldErrors['target.path']}<Field.Error
											>{fieldErrors['target.path']}</Field.Error
										>{/if}
								</Field.Field>
							</div>
						{/if}
					{/if}
				{/if}

				{#if requestTarget}
					{#if hasBody}
						<Field.Field data-invalid={invalid('target.body')}>
							<Field.Label for="cron-body"
								>Body <span class="font-normal text-muted-foreground">optional</span></Field.Label
							>
							<Textarea
								id="cron-body"
								aria-invalid={invalid('target.body')}
								bind:value={body}
								rows={4}
								class="font-mono text-sm"
								placeholder={'{"at":"{{scheduledTime}}"}'}
							/>
							{@render templateHint()}
							{#if fieldErrors['target.body']}<Field.Error>{fieldErrors['target.body']}</Field.Error
								>{/if}
						</Field.Field>
					{/if}

					<Field.Set>
						<Field.Legend variant="label">Headers</Field.Legend>
						{#if keepHeaders}
							<div class="flex flex-wrap items-center gap-2">
								{#each existingHeaders as header (header)}
									<Badge variant="secondary" class="font-mono font-normal"
										><KeyRoundIcon />{header}: unchanged</Badge
									>
								{/each}
								<Button
									type="button"
									variant="outline"
									size="sm"
									onclick={() => (
										(headersMode = 'replace'),
										(headers = existingHeaders.map((header) => ({ name: header, value: '' })))
									)}
								>
									Replace headers
								</Button>
							</div>
							<Field.Description
								>Values are stored sealed and never shown. Replacing them means entering every value
								again.</Field.Description
							>
						{:else}
							<Field.Description
								>Write-only: values are sealed and never shown again. Yoal adds its own <code
									class="font-mono">Yoal-Cron-*</code
								> headers.</Field.Description
							>
							{#each headers as header, index (index)}
								<div class="flex gap-2">
									<Input
										bind:value={header.name}
										placeholder="Authorization"
										class="w-48 font-mono text-sm"
										aria-label="Header {index + 1} name"
										autocomplete="off"
									/>
									<Input
										bind:value={header.value}
										placeholder="Bearer …"
										type="password"
										class="flex-1 font-mono text-sm"
										aria-label="Header {index + 1} value"
										autocomplete="off"
									/>
									<Button
										type="button"
										variant="ghost"
										size="icon"
										aria-label="Remove header {index + 1}"
										onclick={() => (headers = headers.filter((_, i) => i !== index))}
									>
										<XIcon />
									</Button>
								</div>
							{/each}
							{#if headers.length < cronLimits.headers}
								<div>
									<Button
										type="button"
										variant="outline"
										size="sm"
										onclick={() => (headers = [...headers, { name: '', value: '' }])}
									>
										<PlusIcon />Add header
									</Button>
								</div>
							{/if}
						{/if}
					</Field.Set>

					<div class="grid gap-4 sm:grid-cols-2">
						<Field.Field data-invalid={invalid('target.successStatuses')}>
							<Field.Label for="cron-statuses">Success means</Field.Label>
							<NativeSelect.Root
								id="cron-statuses"
								aria-invalid={invalid('target.successStatuses')}
								bind:value={statusesMode}
								class="w-full"
							>
								<NativeSelect.Option value="2xx">Any 2xx</NativeSelect.Option>
								<NativeSelect.Option value="2xx-3xx">Any 2xx or 3xx</NativeSelect.Option>
								<NativeSelect.Option value="custom">These codes</NativeSelect.Option>
							</NativeSelect.Root>
							{#if fieldErrors['target.successStatuses']}<Field.Error
									>{fieldErrors['target.successStatuses']}</Field.Error
								>{/if}
						</Field.Field>
						{#if statusesMode === 'custom'}
							<Field.Field>
								<Field.Label for="cron-custom-statuses">Codes</Field.Label>
								<Input
									id="cron-custom-statuses"
									bind:value={customStatuses}
									placeholder="200, 204"
									class="font-mono text-sm"
								/>
							</Field.Field>
						{/if}
					</div>

					{#if targetType === 'http'}
						<Field.Field orientation="horizontal">
							<Switch id="cron-sign" bind:checked={sign} />
							<Field.Content>
								<Field.Label for="cron-sign">Sign requests</Field.Label>
								<Field.Description>
									Adds <code class="font-mono">X-Yoal-Signature</code> with a per-schedule secret, shown
									once after saving.
								</Field.Description>
							</Field.Content>
						</Field.Field>
						{#if choices.platformAdmin}
							<Field.Field orientation="horizontal">
								<Switch id="cron-private" bind:checked={allowPrivate} />
								<Field.Content>
									<Field.Label for="cron-private">Allow private networks</Field.Label>
									<Field.Description
										>Platform admins only: private, loopback and link-local addresses, and plain
										http.</Field.Description
									>
								</Field.Content>
							</Field.Field>
						{/if}
					{/if}
				{/if}
			</Field.Group>
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Behaviour</Card.Title>
			<Card.Description>Timeouts, retries, overlaps and what to keep.</Card.Description>
		</Card.Header>
		<Card.Content>
			<Field.Group>
				<div class="grid gap-4 sm:grid-cols-3">
					<Field.Field data-invalid={invalid('timeoutSeconds')}>
						<Field.Label for="cron-timeout">Timeout</Field.Label>
						<InputGroup.Root>
							<InputGroup.Input
								id="cron-timeout"
								aria-invalid={invalid('timeoutSeconds')}
								type="number"
								min={cronLimits.minTimeoutSeconds}
								max={maxTimeout}
								bind:value={timeoutSeconds}
								class="font-mono text-sm"
							/>
							<InputGroup.Addon align="inline-end"
								><InputGroup.Text class="font-mono text-xs">s</InputGroup.Text></InputGroup.Addon
							>
						</InputGroup.Root>
						<Field.Description
							>Up to {maxTimeout / 60} minutes{targetType === 'database'
								? ''
								: ' (database calls: 15)'}.</Field.Description
						>
						{#if fieldErrors['timeoutSeconds']}<Field.Error
								>{fieldErrors['timeoutSeconds']}</Field.Error
							>{/if}
					</Field.Field>
					<Field.Field data-invalid={invalid('maxRetries')}>
						<Field.Label for="cron-retries">Retries</Field.Label>
						<Input
							id="cron-retries"
							aria-invalid={invalid('maxRetries')}
							type="number"
							min={0}
							max={cronLimits.maxRetries}
							bind:value={maxRetries}
							class="font-mono text-sm"
						/>
						<Field.Description
							>30 s, 1 min, 2 min… up to an hour, or the receiver's Retry-After.</Field.Description
						>
						{#if fieldErrors['maxRetries']}<Field.Error>{fieldErrors['maxRetries']}</Field.Error
							>{/if}
					</Field.Field>
					<Field.Field>
						<Field.Label for="cron-retry-on">Retry on</Field.Label>
						<NativeSelect.Root id="cron-retry-on" bind:value={retryOn} class="w-full">
							<NativeSelect.Option value="transient">Transient failures</NativeSelect.Option>
							<NativeSelect.Option value="any">Any failure</NativeSelect.Option>
						</NativeSelect.Root>
						<Field.Description
							>Transient: network errors, timeouts, 408, 425, 429 and 5xx.</Field.Description
						>
					</Field.Field>
				</div>
				<div class="grid gap-4 sm:grid-cols-3">
					<Field.Field>
						<Field.Label for="cron-concurrency">If the last run is still going</Field.Label>
						<NativeSelect.Root id="cron-concurrency" bind:value={concurrency} class="w-full">
							<NativeSelect.Option value="forbid">Skip this one</NativeSelect.Option>
							<NativeSelect.Option value="allow">Run both</NativeSelect.Option>
							<NativeSelect.Option value="replace">Cancel it, run this one</NativeSelect.Option>
						</NativeSelect.Root>
					</Field.Field>
					<Field.Field>
						<Field.Label for="cron-catch-up">After an outage</Field.Label>
						<NativeSelect.Root id="cron-catch-up" bind:value={catchUp} class="w-full">
							<NativeSelect.Option value="none">Run a missed time once</NativeSelect.Option>
							<NativeSelect.Option value="skip"
								>Skip anything over a minute late</NativeSelect.Option
							>
						</NativeSelect.Root>
					</Field.Field>
					<Field.Field data-invalid={invalid('pauseAfterFailures')}>
						<Field.Label for="cron-pause-after">Pause after</Field.Label>
						<InputGroup.Root>
							<InputGroup.Input
								id="cron-pause-after"
								aria-invalid={invalid('pauseAfterFailures')}
								type="number"
								min={1}
								max={cronLimits.maxPauseAfterFailures}
								bind:value={pauseAfter}
								placeholder="never"
								class="font-mono text-sm"
							/>
							<InputGroup.Addon align="inline-end"
								><InputGroup.Text class="text-xs">failures in a row</InputGroup.Text
								></InputGroup.Addon
							>
						</InputGroup.Root>
						{#if fieldErrors['pauseAfterFailures']}<Field.Error
								>{fieldErrors['pauseAfterFailures']}</Field.Error
							>{/if}
					</Field.Field>
				</div>
				<Field.Field orientation="horizontal">
					<Switch id="cron-store" bind:checked={storeResponse} />
					<Field.Content>
						<Field.Label for="cron-store">Keep responses</Field.Label>
						<Field.Description
							>Store each run's response body or first row, cut to {cronLimits.responseBytes / 1024} KiB.
							Anyone with cron:read can see it.</Field.Description
						>
					</Field.Content>
				</Field.Field>
			</Field.Group>
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Identity</Card.Title>
			<Card.Description
				>Who each run acts as. Their access is checked again on every run.</Card.Description
			>
		</Card.Header>
		<Card.Content>
			<Field.Group>
				<Field.Field>
					<Field.Label for="cron-run-as">Run as</Field.Label>
					<NativeSelect.Root id="cron-run-as" bind:value={runAs} class="max-w-md">
						{#if editing}
							<NativeSelect.Option value="keep">
								Keep: {editing.runAs.kind === 'serviceAccount' ? 'service account ' : ''}{editing
									.runAs.name ?? editing.runAs.id}
							</NativeSelect.Option>
						{/if}
						<NativeSelect.Option value="creator"
							>Me (my access, capped by my role on each run)</NativeSelect.Option
						>
						{#each choices.serviceAccounts as account (account.id)}
							<NativeSelect.Option value="sa:{account.id}"
								>Service account {account.name}</NativeSelect.Option
							>
						{/each}
					</NativeSelect.Root>
					<Field.Description>
						If the person leaves the organisation or loses access to the target, runs fail with the
						reason instead of running.
					</Field.Description>
				</Field.Field>
				<Field.Field orientation="horizontal">
					<Switch id="cron-enabled" bind:checked={enabled} />
					<Field.Content>
						<Field.Label for="cron-enabled">Enabled</Field.Label>
						<Field.Description
							>A paused schedule keeps its history and can still be run by hand.</Field.Description
						>
					</Field.Content>
				</Field.Field>
			</Field.Group>
		</Card.Content>
	</Card.Root>

	<div class="flex justify-end gap-2">
		<Button variant="outline" href={cancelHref}>Cancel</Button>
		<Button type="submit" disabled={pending}>
			{#if pending}<Spinner />{/if}
			{editing ? 'Save changes' : 'Create schedule'}
		</Button>
	</div>
</form>

<Dialog.Root open={secret !== null} onOpenChange={(open) => !open && void closeSecret()}>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Signing secret</Dialog.Title>
			<Dialog.Description>
				Requests carry <code class="font-mono">X-Yoal-Signature: t=…,v1=…</code>, an HMAC-SHA256 of
				<code class="font-mono">t.body</code> with this secret. It is shown once; copy it now.
			</Dialog.Description>
		</Dialog.Header>
		<div class="flex items-center gap-2 rounded-md border bg-muted/40 p-2">
			<code class="min-w-0 flex-1 truncate font-mono text-sm">{secret}</code>
			<CopyButton value={secret ?? ''} label="Copy secret" />
		</div>
		<Dialog.Footer>
			<Button onclick={() => void closeSecret()}>I've copied it</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

{#snippet methodSelect(id: string)}
	<Field.Field>
		<Field.Label for={id}>Method</Field.Label>
		<NativeSelect.Root {id} bind:value={method} class="w-full">
			{#each METHODS as item (item)}
				<NativeSelect.Option value={item}>{item}</NativeSelect.Option>
			{/each}
		</NativeSelect.Root>
	</Field.Field>
{/snippet}

{#snippet templateHint()}
	<Field.Description>
		Replaced on each run: <code class="font-mono">{'{{scheduledTime}}'}</code>,
		<code class="font-mono">{'{{runId}}'}</code>,
		<code class="font-mono">{'{{attempt}}'}</code> and
		<code class="font-mono">{'{{scheduleName}}'}</code>.
	</Field.Description>
{/snippet}
