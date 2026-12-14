<script lang="ts">
	import { enhance } from '$app/forms';
	import BadgeCheckIcon from '@lucide/svelte/icons/badge-check';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import LogInIcon from '@lucide/svelte/icons/log-in';
	import ServerIcon from '@lucide/svelte/icons/server';
	import ShieldIcon from '@lucide/svelte/icons/shield';
	import { notify } from '#lib/actions.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import Panel from '../../_lib/Panel.svelte';
	import ConfigProgress from '../ConfigProgress.svelte';
	import EnvironmentHeader from './_EnvironmentHeader.svelte';
	import NodeEnvCard from './_NodeEnvCard.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();

	const fieldErrors = $derived(
		(form as { fieldErrors?: Record<string, string> } | null)?.fieldErrors ?? {}
	);
	const canEdit = $derived(data.availability === 'ready' || data.availability === 'local');
	let saving = $state<string | null>(null);

	const titles: Record<string, { title: string; description: string; icon: typeof ServerIcon }> = {
		signin: {
			title: 'Sign-in',
			description:
				'Social sign-in with GitHub and GitLab, and what a person who arrives through an org’s SSO gets.',
			icon: LogInIcon
		},
		certificates: {
			title: 'Certificates and DNS',
			description:
				'The ACME directory for certificates and the Cloudflare zone Yoal writes records in. The Cloudflare token itself is on Domains.',
			icon: BadgeCheckIcon
		},
		platform: {
			title: 'Platform',
			description:
				'The edge node, upload limits, the cloud shell image and where releases come from.',
			icon: ServerIcon
		},
		ha: {
			title: 'Control-plane addresses',
			description:
				'Where agents reach each control plane in a high-availability install. The rest of HA is on Platform → High availability.',
			icon: ShieldIcon
		}
	};
</script>

<svelte:head><title>Values · Environment · Platform · Yoal</title></svelte:head>

<EnvironmentHeader tab="values" />

<div class="space-y-6">
	<ConfigProgress
		status={data.status}
		pending={data.pending}
		inFlight={data.inFlight}
		availability={data.availability}
		restartPending={data.restartPending}
		sections={data.sections.map((item) => item.section)}
	/>

	{#each data.sections as group (group.section)}
		{@const meta = titles[group.section]!}
		<Panel title={meta.title} icon={meta.icon} description={meta.description}>
			<form
				method="POST"
				action="?/save"
				class="space-y-4"
				use:enhance={() => {
					saving = group.section;
					return async ({ result, update }) => {
						saving = null;
						notify(result);
						await update({ reset: false });
					};
				}}
			>
				<input type="hidden" name="section" value={group.section} />
				<div class="grid gap-4 md:grid-cols-2">
					{#each group.settings as setting (setting.key)}
						{@const value = group.current.values[setting.key] ?? ''}
						{@const isSet = group.current.secretsSet.includes(setting.key)}
						<Field.Field class={setting.input === 'list' ? 'md:col-span-2' : ''}>
							<Field.Label for={setting.key} class="flex items-center gap-2">
								{setting.label}
								{#if setting.secret}
									<Badge variant={isSet ? 'success' : 'outline'}>
										<KeyRoundIcon class="size-3" />{isSet ? 'set' : 'not set'}
									</Badge>
								{/if}
							</Field.Label>
							{#if setting.input === 'select' && setting.options}
								<NativeSelect.Root
									id={setting.key}
									name={setting.key}
									class="w-full"
									{value}
									disabled={!canEdit}
								>
									<NativeSelect.Option value="">Default — {setting.defaultText}</NativeSelect.Option
									>
									{#each setting.options as option (option.value)}
										<NativeSelect.Option value={option.value}>{option.label}</NativeSelect.Option>
									{/each}
								</NativeSelect.Root>
							{:else}
								<Input
									id={setting.key}
									name={setting.key}
									type={setting.secret ? 'password' : setting.input === 'number' ? 'text' : 'text'}
									inputmode={setting.input === 'number' ? 'numeric' : undefined}
									autocomplete="off"
									value={setting.secret ? '' : value}
									placeholder={setting.secret
										? isSet
											? 'Leave blank to keep the saved value'
											: ''
										: (setting.placeholder ?? `Default — ${setting.defaultText}`)}
									disabled={!canEdit}
									aria-invalid={fieldErrors[setting.key] ? true : undefined}
								/>
							{/if}
							<Field.Description>
								{setting.description}
								<span class="text-muted-foreground"> Unset: {setting.defaultText}.</span>
							</Field.Description>
							{#if fieldErrors[setting.key]}<Field.Error>{fieldErrors[setting.key]}</Field.Error
								>{/if}
						</Field.Field>
					{/each}
				</div>
				<div class="flex items-center justify-between gap-3">
					<p class="text-xs text-muted-foreground">
						Saving writes /etc/yoal/yoal.env and restarts the control plane; if it does not come
						back, the previous settings are restored. An empty field goes back to the default.
					</p>
					<Button type="submit" disabled={!canEdit || data.inFlight || saving !== null}>
						{saving === group.section ? 'Saving…' : 'Save'}
					</Button>
				</div>
			</form>
		</Panel>
	{/each}

	<NodeEnvCard
		scope={data.nodeEnv.scope}
		nodes={data.nodeEnv.nodes}
		view={data.nodeEnv.view}
		settings={data.nodeEnv.settings}
	/>
</div>
