<script lang="ts">
	import { goto } from '$app/navigation';
	import Building2Icon from '@lucide/svelte/icons/building-2';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';

	/**
	 * Create an organisation (docs/ORGANISATIONS.md O5). The server decides who may: platform admins
	 * always, everyone else only while self-service is on. A platform admin can name another
	 * person as owner, who is then invited instead of the admin joining.
	 */
	let {
		open = $bindable(false),
		platformAdmin = false,
		oncreated
	}: {
		open?: boolean;
		platformAdmin?: boolean;
		/** Called with the new org; by default the page reloads into it. */
		oncreated?: (org: {
			id: string;
			name: string;
			slug: string;
			invitation: { email: string } | null;
		}) => void;
	} = $props();

	let name = $state('');
	let slug = $state('');
	let ownerEmail = $state('');
	let pending = $state(false);
	let error = $state('');

	$effect(() => {
		if (open) {
			error = '';
			pending = false;
		}
	});

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (pending) return;
		pending = true;
		error = '';
		try {
			const response = await fetch('/api/v1/orgs', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					name,
					...(slug.trim() ? { slug: slug.trim() } : {}),
					...(platformAdmin && ownerEmail.trim() ? { ownerEmail: ownerEmail.trim() } : {})
				})
			});
			const body = (await response.json().catch(() => ({}))) as {
				id?: string;
				name?: string;
				slug?: string;
				invitation?: { email: string } | null;
				message?: string;
			};
			if (!response.ok || !body.id) {
				error = body.message ?? 'Could not create the organisation.';
				return;
			}
			open = false;
			const created = {
				id: body.id,
				name: body.name ?? name,
				slug: body.slug ?? '',
				invitation: body.invitation ?? null
			};
			name = slug = ownerEmail = '';
			if (oncreated) oncreated(created);
			else if (!created.invitation) await goto('/overview', { invalidateAll: true });
		} catch {
			error = 'Could not create the organisation. Check your connection and try again.';
		} finally {
			pending = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-md">
		<form onsubmit={submit} class="grid gap-5">
			<Dialog.Header>
				<Dialog.Title class="flex items-center gap-2"
					><Building2Icon class="size-4 text-muted-foreground" /> Create organisation</Dialog.Title
				>
				<Dialog.Description>
					An organisation has its own projects, databases, members and limits. You can switch
					between organisations from the header.
				</Dialog.Description>
			</Dialog.Header>

			<Field.Group>
				<Field.Field>
					<Field.Label for="org-name">Name</Field.Label>
					<Input
						id="org-name"
						bind:value={name}
						required
						maxlength={64}
						autocomplete="organization"
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="org-slug"
						>Slug <span class="font-normal text-muted-foreground">(optional)</span></Field.Label
					>
					<Input
						id="org-slug"
						bind:value={slug}
						maxlength={48}
						pattern="[a-z0-9](-?[a-z0-9])+"
						placeholder="made from the name"
						class="font-mono"
					/>
					<Field.Description>
						Names the registry namespace (<code class="font-mono">slug/image</code>). Lowercase
						letters, digits and single hyphens.
					</Field.Description>
				</Field.Field>
				{#if platformAdmin}
					<Field.Field>
						<Field.Label for="org-owner"
							>Owner email <span class="font-normal text-muted-foreground">(optional)</span
							></Field.Label
						>
						<Input id="org-owner" type="email" bind:value={ownerEmail} maxlength={320} />
						<Field.Description>
							Create it for someone else: they are invited as owner and you are not added.
						</Field.Description>
					</Field.Field>
				{/if}
			</Field.Group>

			{#if error}
				<Alert.Root variant="destructive"
					><CircleAlertIcon /><Alert.Description>{error}</Alert.Description></Alert.Root
				>
			{/if}

			<Dialog.Footer>
				<Button type="button" variant="outline" onclick={() => (open = false)} disabled={pending}
					>Cancel</Button
				>
				<Button type="submit" disabled={pending || !name.trim()}>
					{#if pending}<Spinner />{/if}
					Create
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
