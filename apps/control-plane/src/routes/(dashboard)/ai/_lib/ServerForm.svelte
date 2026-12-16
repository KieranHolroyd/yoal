<script lang="ts">
	import { untrack } from 'svelte';
	import { defaultAiEnvPrefix } from '@yoal/contracts';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { formatBytes } from '../../_lib/format.js';
	import HardwareBadge from './HardwareBadge.svelte';
	import { engineLabel, hardwareSuffix, taskLabel, type ModelChoice } from './ai.js';

	/** Fields for a new dedicated or shared model server (AI7). */
	let {
		models,
		projects = [],
		errors = {},
		shared = false,
		initialModel = ''
	}: {
		models: ModelChoice[];
		projects?: Array<{ slug: string; name: string }>;
		errors?: Record<string, string>;
		shared?: boolean;
		initialModel?: string;
	} = $props();

	let modelName = $state(untrack(() => initialModel || models[0]?.name || ''));
	let name = $state('');
	let project = $state('');
	let envPrefix = $state('');

	const model = $derived(models.find((item) => item.name === modelName) ?? null);
	const suggestedMemory = $derived(model ? (model.recommendedMemoryMb ?? model.minMemoryMb) : 1024);
	const prefixPreview = $derived((envPrefix || defaultAiEnvPrefix(name || 'server')).toUpperCase());
</script>

<Field.Group>
	<Field.Field data-invalid={errors.model ? true : undefined}>
		<Field.Label for="ai-model">Model</Field.Label>
		<NativeSelect.Root id="ai-model" name="model" bind:value={modelName} class="w-full" required>
			{#each models as item (item.name)}
				<NativeSelect.Option value={item.name}>
					{item.name} — {item.tasks.map(taskLabel).join(', ')}{hardwareSuffix(item.hardware)}
				</NativeSelect.Option>
			{/each}
		</NativeSelect.Root>
		{#if model}
			<Field.Description>
				{engineLabel(model.engine)} · {formatBytes(model.bytes)} of weights · needs at least {model.minMemoryMb}
				MB
				{#if model.scope === 'org'}· your organisation's model{/if}
			</Field.Description>
			{#if model.hardware}
				<div class="flex flex-wrap items-center gap-2">
					<HardwareBadge hardware={model.hardware} />
					{#if model.hardware.largeForCpu}
						<p class="text-xs text-warning">
							A large model on CPU answers slowly. A provider model, or a smaller model first in an
							alias, keeps apps responsive.
						</p>
					{/if}
				</div>
			{/if}
		{/if}
		{#if errors.model}<Field.Error>{errors.model}</Field.Error>{/if}
	</Field.Field>

	<Field.Field data-invalid={errors.name ? true : undefined}>
		<Field.Label for="ai-name">Name</Field.Label>
		<InputGroup.Root>
			{#if shared}
				<InputGroup.Addon
					><InputGroup.Text class="font-mono text-xs">yoal/</InputGroup.Text></InputGroup.Addon
				>
			{/if}
			<InputGroup.Input
				id="ai-name"
				name="name"
				bind:value={name}
				placeholder={modelName ? modelName.split(/[^a-z0-9-]/)[0] : 'ocr'}
				required
				autocapitalize="off"
				spellcheck="false"
				class="font-mono text-sm"
				aria-invalid={errors.name ? 'true' : undefined}
			/>
		</InputGroup.Root>
		<Field.Description>
			{shared
				? 'Callers use this route name in the model field.'
				: 'Apps call it by this name through the gateway. Lowercase letters, digits and hyphens.'}
		</Field.Description>
		{#if errors.name}<Field.Error>{errors.name}</Field.Error>{/if}
	</Field.Field>

	<div class="grid gap-4 sm:grid-cols-3">
		<Field.Field data-invalid={errors.memoryMb ? true : undefined}>
			<Field.Label for="ai-memory">Memory</Field.Label>
			<InputGroup.Root>
				<InputGroup.Input
					id="ai-memory"
					name="memoryMb"
					type="number"
					min={model?.minMemoryMb ?? 256}
					max={262144}
					placeholder={String(suggestedMemory)}
					class="font-mono text-sm"
				/>
				<InputGroup.Addon align="inline-end"
					><InputGroup.Text class="font-mono text-xs">MB</InputGroup.Text></InputGroup.Addon
				>
			</InputGroup.Root>
			{#if errors.memoryMb}<Field.Error>{errors.memoryMb}</Field.Error>{/if}
		</Field.Field>
		<Field.Field data-invalid={errors.cpus ? true : undefined}>
			<Field.Label for="ai-cpus">CPUs</Field.Label>
			<InputGroup.Root>
				<InputGroup.Input
					id="ai-cpus"
					name="cpus"
					type="number"
					min={0.25}
					max={64}
					step={0.25}
					placeholder="auto"
					class="font-mono text-sm"
				/>
				<InputGroup.Addon align="inline-end"
					><InputGroup.Text class="font-mono text-xs">vCPU</InputGroup.Text></InputGroup.Addon
				>
			</InputGroup.Root>
			{#if errors.cpus}<Field.Error>{errors.cpus}</Field.Error>{/if}
		</Field.Field>
		<Field.Field>
			<Field.Label for="ai-idle">When idle</Field.Label>
			<NativeSelect.Root id="ai-idle" name="idleMode" value="stop" class="w-full">
				<NativeSelect.Option value="stop">Scale to zero</NativeSelect.Option>
				<NativeSelect.Option value="always">Always on</NativeSelect.Option>
			</NativeSelect.Root>
		</Field.Field>
	</div>
	<p class="-mt-2 text-xs text-muted-foreground">
		Blank memory uses {suggestedMemory} MB. Scale to zero frees the memory after 15 idle minutes; the
		next request waits while it starts again.
	</p>

	{#if !shared && projects.length > 0}
		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="ai-project">Direct access for a project</Field.Label>
				<NativeSelect.Root id="ai-project" name="project" bind:value={project} class="w-full">
					<NativeSelect.Option value="">None — gateway only</NativeSelect.Option>
					{#each projects as item (item.slug)}
						<NativeSelect.Option value={item.slug}>{item.name}</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>
			{#if project}
				<Field.Field data-invalid={errors.envPrefix ? true : undefined}>
					<Field.Label for="ai-prefix">Variable prefix</Field.Label>
					<Input
						id="ai-prefix"
						name="envPrefix"
						bind:value={envPrefix}
						placeholder={defaultAiEnvPrefix(name || 'server')}
						class="font-mono text-sm uppercase"
					/>
					{#if errors.envPrefix}<Field.Error>{errors.envPrefix}</Field.Error>{/if}
				</Field.Field>
			{/if}
		</div>
		{#if project}
			<p class="-mt-2 text-xs text-muted-foreground">
				The project receives <code class="font-mono">{prefixPreview}_URL</code> and reaches the engine's
				native API privately, without the gateway.
			</p>
		{/if}
	{/if}
</Field.Group>
