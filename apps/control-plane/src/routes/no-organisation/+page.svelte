<script lang="ts">
	import { enhance } from '$app/forms';
	import Building2Icon from '@lucide/svelte/icons/building-2';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import MailIcon from '@lucide/svelte/icons/mail';
	import { authClient } from '#lib/auth-client.js';
	import AuthShell from '#lib/components/yoal/AuthShell.svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let pending = $state(false);

	async function signOut() {
		await authClient.signOut();
		window.location.href = '/login';
	}
</script>

<svelte:head>
	<title>No organisation · Yoal</title>
</svelte:head>

<AuthShell
	eyebrow="Organisations"
	title="You are not in an organisation"
	description="Projects, databases and everything else in Yoal belong to an organisation."
>
	{#if data.invitations.length > 0}
		<div class="space-y-2">
			<p class="text-sm font-medium">Invitations for {data.email}</p>
			{#each data.invitations as invitation (invitation.id)}
				<a
					href="/accept-invitation/{invitation.id}"
					class="flex items-center gap-3 rounded-xl border bg-card p-3.5 shadow-xs transition-colors hover:bg-muted/40"
				>
					<MailIcon class="size-4 text-muted-foreground" />
					<span class="min-w-0 flex-1 truncate text-sm font-medium">{invitation.orgName}</span>
					{#if invitation.role}<span class="text-xs text-muted-foreground capitalize"
							>{invitation.role}</span
						>{/if}
				</a>
			{/each}
		</div>
	{:else}
		<p class="text-sm text-muted-foreground">
			No invitations are waiting for {data.email ?? 'your address'}. Ask an organisation's owner to
			invite you{data.allowance.allowed ? ', or create your own below' : ''}.
		</p>
	{/if}

	{#if data.allowance.allowed}
		<form
			method="POST"
			action="?/create"
			class="mt-6 grid gap-3"
			use:enhance={() => {
				pending = true;
				return async ({ update }) => {
					await update();
					pending = false;
				};
			}}
		>
			<label class="grid gap-1.5 text-sm font-medium">
				Organisation name
				<Input name="name" required maxlength={64} autocomplete="organization" />
			</label>
			<Button type="submit" size="lg" class="h-10" disabled={pending}>
				<Building2Icon />{pending ? 'Creating…' : 'Create organisation'}
			</Button>
		</form>
	{/if}

	{#if form?.message}
		<Alert.Root variant="destructive" class="mt-4"
			><CircleAlertIcon /><Alert.Description>{form.message}</Alert.Description></Alert.Root
		>
	{/if}

	{#snippet footer()}
		Signed in as {data.email}. <button class="underline" onclick={signOut}>Sign out</button>
	{/snippet}
</AuthShell>
