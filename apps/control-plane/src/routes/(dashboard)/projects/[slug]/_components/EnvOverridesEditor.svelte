<script lang="ts">
	import LockIcon from '@lucide/svelte/icons/lock';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import VariableIcon from '@lucide/svelte/icons/variable';
	import XIcon from '@lucide/svelte/icons/x';
	import {
		applyEnvOverrides,
		envOverridesIssues,
		secretRefEnvName,
		type EnvOverrides,
		type EnvScopeView,
		type SecretRef,
		type WorkloadSpec
	} from '@yoal/contracts';
	import type { SecretView } from '@yoal/core';
	import { runAction } from '#lib/actions.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';

	/**
	 * One environment's variable overrides (D384). Production is the base; this scope inherits every
	 * base variable unless it overrides it with a plain value or a secret reference, or unsets it.
	 * Secret values are never shown, only names; a per-environment secret is referenced by name.
	 */
	let {
		scope,
		spec,
		secrets,
		canEdit
	}: {
		scope: EnvScopeView;
		spec: WorkloadSpec | null;
		/** Secrets this project can reference. */
		secrets: SecretView[];
		canEdit: boolean;
	} = $props();

	type Draft = { env: Record<string, string>; secrets: SecretRef[]; unset: string[] };

	let draft = $state<Draft>({ env: {}, secrets: [], unset: [] });
	let saving = $state(false);
	let newName = $state('');
	let newKind = $state<'plain' | 'secret' | 'unset'>('plain');
	let newValue = $state('');
	let newSecret = $state('');
	let newVersion = $state('');

	function reset() {
		draft = {
			env: { ...scope.overrides.env },
			secrets: scope.overrides.secrets.map((ref) => ({ ...ref })),
			unset: [...scope.overrides.unset]
		};
	}

	$effect(() => {
		// Re-read whenever the page data for this scope changes (after a save or a switch).
		void scope.scope;
		void scope.overrides;
		reset();
	});

	const base = $derived({ env: spec?.env ?? {}, secrets: spec?.secrets ?? [] });
	const effective = $derived(applyEnvOverrides(base, draft as EnvOverrides));
	const issues = $derived(envOverridesIssues(draft as EnvOverrides));
	const dirty = $derived(JSON.stringify(draft) !== JSON.stringify(scope.overrides));
	const secretNames = $derived([...new Set(secrets.map((secret) => secret.name))].sort());

	type Row = {
		name: string;
		base: string | null;
		state: 'inherited' | 'overridden' | 'unset' | 'added';
		value: string;
	};

	function describeRef(ref: SecretRef): string {
		return `secret ${ref.name}${ref.version ? ` v${ref.version}` : ''}${ref.delivery === 'file' ? ' (file)' : ''}`;
	}

	const rows = $derived.by((): Row[] => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a local lookup rebuilt by the derived, not state
		const baseValues = new Map<string, string>();
		for (const [name, value] of Object.entries(base.env)) baseValues.set(name, value);
		for (const ref of base.secrets) baseValues.set(secretRefEnvName(ref), describeRef(ref));
		const overridden = new Set<string>([
			...Object.keys(draft.env),
			...draft.secrets.map((ref) => secretRefEnvName(ref))
		]);
		const unset = new Set(draft.unset);
		const names = new Set<string>([...baseValues.keys(), ...overridden, ...unset]);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a local lookup rebuilt by the derived, not state
		const effectiveValues = new Map<string, string>();
		for (const [name, value] of Object.entries(effective.env)) effectiveValues.set(name, value);
		for (const ref of effective.secrets)
			effectiveValues.set(secretRefEnvName(ref), describeRef(ref));
		return [...names].sort().map((name) => ({
			name,
			base: baseValues.get(name) ?? null,
			state: unset.has(name)
				? 'unset'
				: overridden.has(name)
					? baseValues.has(name)
						? 'overridden'
						: 'added'
					: 'inherited',
			value: effectiveValues.get(name) ?? ''
		}));
	});

	function revert(name: string) {
		const env = { ...draft.env };
		delete env[name];
		draft = {
			env,
			secrets: draft.secrets.filter((ref) => secretRefEnvName(ref) !== name && ref.name !== name),
			unset: draft.unset.filter((item) => item !== name)
		};
	}

	function unset(name: string) {
		revert(name);
		draft = { ...draft, unset: [...draft.unset, name] };
	}

	function setPlain(name: string, value: string) {
		revert(name);
		draft = { ...draft, env: { ...draft.env, [name]: value } };
	}

	function add() {
		const name = newName.trim();
		if (newKind === 'secret') {
			if (!newSecret) return;
			const version = Number(newVersion);
			revert(newSecret);
			draft = {
				...draft,
				secrets: [
					...draft.secrets,
					{ name: newSecret, delivery: 'env', ...(newVersion && version > 0 ? { version } : {}) }
				]
			};
		} else {
			if (!name) return;
			if (newKind === 'unset') unset(name);
			else setPlain(name, newValue);
		}
		newName = '';
		newValue = '';
		newSecret = '';
		newVersion = '';
	}

	async function save() {
		saving = true;
		await runAction('?/saveEnvOverrides', {
			overrides: JSON.stringify({ scope: scope.scope, ...draft, newSecrets: [] })
		});
		saving = false;
	}

	const stateBadge: Record<
		Row['state'],
		{ label: string; variant: 'neutral' | 'info' | 'warning' | 'brand' }
	> = {
		inherited: { label: 'inherited', variant: 'neutral' },
		overridden: { label: 'overridden', variant: 'info' },
		added: { label: 'only here', variant: 'brand' },
		unset: { label: 'unset', variant: 'warning' }
	};
</script>

<Card.Root class="gap-0 py-0">
	<Card.Header class="border-b py-4">
		<div class="flex items-start gap-3">
			<span
				class="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
			>
				<VariableIcon class="size-4" />
			</span>
			<div class="space-y-1">
				<Card.Title>{scope.label} variables</Card.Title>
				<Card.Description>
					{scope.label} inherits the production variables. Override a value, point it at another secret
					or version, or unset it here. Deployments made {scope.scope === 'preview'
						? 'as previews'
						: `in ${scope.label}`} snapshot the result; a running app deployed here restarts on save.
				</Card.Description>
			</div>
		</div>
		{#if canEdit}
			<Card.Action class="flex items-center gap-2 self-center">
				<Button variant="ghost" size="sm" onclick={reset} disabled={!dirty || saving}>
					<RotateCcwIcon />Discard
				</Button>
				<Button size="sm" onclick={save} disabled={!dirty || saving || issues.length > 0}>
					{#if saving}<Spinner />{/if}Save overrides
				</Button>
			</Card.Action>
		{/if}
	</Card.Header>
	<Card.Content class="space-y-4 py-4">
		{#if issues.length > 0}
			<ul class="space-y-1 text-sm text-destructive">
				{#each issues as issue (issue)}<li>{issue}</li>{/each}
			</ul>
		{/if}
		{#if rows.length === 0}
			<p class="text-sm text-muted-foreground">
				No variables yet. Add the base variables under Production first.
			</p>
		{:else}
			<Table.Root>
				<Table.Header>
					<Table.Row>
						<Table.Head>Name</Table.Head>
						<Table.Head class="hidden md:table-cell">Production</Table.Head>
						<Table.Head>{scope.label}</Table.Head>
						<Table.Head class="w-0"><span class="sr-only">Actions</span></Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each rows as row (row.name)}
						{@const plainOverride = Object.hasOwn(draft.env, row.name)}
						<Table.Row>
							<Table.Cell class="font-mono text-xs">
								{row.name}
								<Badge variant={stateBadge[row.state].variant} class="ml-1"
									>{stateBadge[row.state].label}</Badge
								>
							</Table.Cell>
							<Table.Cell
								class="hidden max-w-48 truncate font-mono text-xs text-muted-foreground md:table-cell"
							>
								{row.base ?? '—'}
							</Table.Cell>
							<Table.Cell class="min-w-40">
								{#if row.state === 'unset'}
									<span class="text-xs text-muted-foreground">not set in {scope.label}</span>
								{:else if plainOverride && canEdit}
									<Input
										class="h-8 font-mono text-xs"
										aria-label="{row.name} in {scope.label}"
										value={draft.env[row.name]}
										oninput={(event) =>
											setPlain(row.name, (event.currentTarget as HTMLInputElement).value)}
									/>
								{:else}
									<span class="flex items-center gap-1 truncate font-mono text-xs">
										{#if row.value.startsWith('secret ')}<LockIcon class="size-3 shrink-0" />{/if}
										{row.value}
									</span>
								{/if}
							</Table.Cell>
							<Table.Cell>
								{#if canEdit}
									<div class="flex justify-end gap-1">
										{#if row.state === 'inherited'}
											<Button
												variant="ghost"
												size="sm"
												onclick={() => setPlain(row.name, base.env[row.name] ?? '')}
												>Override</Button
											>
											<Button variant="ghost" size="sm" onclick={() => unset(row.name)}
												>Unset</Button
											>
										{:else}
											<Button
												variant="ghost"
												size="icon-sm"
												aria-label="Revert {row.name} to production"
												onclick={() => revert(row.name)}><XIcon /></Button
											>
										{/if}
									</div>
								{/if}
							</Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>
		{/if}

		{#if canEdit}
			<div class="flex flex-wrap items-end gap-2 border-t pt-4">
				<NativeSelect.Root bind:value={newKind} aria-label="Kind of override" class="w-36">
					<NativeSelect.Option value="plain">Plain value</NativeSelect.Option>
					<NativeSelect.Option value="secret">Secret</NativeSelect.Option>
					<NativeSelect.Option value="unset">Unset</NativeSelect.Option>
				</NativeSelect.Root>
				{#if newKind === 'secret'}
					<NativeSelect.Root bind:value={newSecret} aria-label="Secret" class="w-56">
						<NativeSelect.Option value="">Choose a secret…</NativeSelect.Option>
						{#each secretNames as name (name)}
							<NativeSelect.Option value={name}>{name}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
					<Input
						class="w-28"
						type="number"
						min="1"
						placeholder="latest"
						aria-label="Pinned version"
						bind:value={newVersion}
					/>
				{:else}
					<Input
						class="w-56 font-mono text-xs"
						placeholder="NAME"
						aria-label="Variable name"
						bind:value={newName}
					/>
					{#if newKind === 'plain'}
						<Input
							class="min-w-40 flex-1 font-mono text-xs"
							placeholder="value"
							aria-label="Value"
							bind:value={newValue}
						/>
					{/if}
				{/if}
				<Button variant="outline" size="sm" onclick={add}><PlusIcon />Add</Button>
			</div>
			<p class="text-xs text-muted-foreground">
				Secrets are referenced by name; create a separately named secret for a value only this
				environment should get, or pin another version of a shared one.
			</p>
		{/if}
	</Card.Content>
</Card.Root>
