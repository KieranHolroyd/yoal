<script lang="ts">
	import PaletteIcon from '@lucide/svelte/icons/palette';
	import { userPoolThemeSchema, type UserPoolTheme, type UserPoolView } from '@yoal/contracts';
	import { runAction } from '#lib/actions.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import PoolShell from '../../../pool/_lib/PoolShell.svelte';
	import { brandingFields, brandingTheme } from './branding.js';

	/**
	 * The hosted sign-in page's branding (D419): display name, accent and background colours and a
	 * logo, validated with the same schema the API uses, beside a live preview drawn with the hosted
	 * pages' own frame (`PoolShell`) and an inert copy of the sign-in form.
	 */
	let { pool, open = $bindable(false) }: { pool: UserPoolView; open?: boolean } = $props();

	let fields = $state(brandingFields({}));
	let saving = $state(false);
	let error = $state('');

	$effect(() => {
		if (open) {
			fields = brandingFields(pool.theme);
			error = '';
		}
	});

	const parsed = $derived(userPoolThemeSchema.safeParse(brandingTheme(fields)));
	const issues = $derived.by(() => {
		const out: Record<string, string> = {};
		if (!parsed.success) for (const issue of parsed.error.issues) out[String(issue.path[0])] ??= issue.message;
		return out;
	});
	/** The preview shows the last valid theme, so a half-typed colour does not blank it. */
	let shown = $state<UserPoolTheme>({});
	$effect(() => {
		if (parsed.success) shown = parsed.data;
	});

	async function save() {
		if (!parsed.success) return;
		saving = true;
		error = '';
		const result = await runAction('?/setPoolBranding', { poolId: pool.id, theme: JSON.stringify(parsed.data) });
		saving = false;
		if (result.type === 'success') open = false;
		else if (result.type === 'failure') {
			const message = (result.data as { message?: unknown } | undefined)?.message;
			error = typeof message === 'string' ? message : 'Saving did not work. Try again.';
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-4xl">
		<Dialog.Header>
			<Dialog.Title class="flex items-center gap-2"><PaletteIcon class="size-4" />Branding for {pool.name}</Dialog.Title>
			<Dialog.Description>
				How the hosted sign-in, sign-up and account pages look to {pool.name}'s users. Leave a field empty to use the
				default.
			</Dialog.Description>
		</Dialog.Header>
		<div class="grid gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
			<Field.Group>
				<Field.Field data-invalid={issues.displayName ? true : undefined}>
					<Field.Label for="brand-name">Display name</Field.Label>
					<Input id="brand-name" bind:value={fields.displayName} maxlength={80} placeholder={pool.name} />
					{#if issues.displayName}<Field.Error>{issues.displayName}</Field.Error>{:else}<Field.Description>Shown as "Sign in to …" and in the page title.</Field.Description>{/if}
				</Field.Field>
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field data-invalid={issues.primaryColor ? true : undefined}>
						<Field.Label for="brand-primary">Accent colour</Field.Label>
						<div class="flex gap-2">
							<input
								type="color"
								aria-label="Pick the accent colour"
								class="h-9 w-10 shrink-0 cursor-pointer rounded-md border bg-transparent p-1"
								value={/^#[0-9a-f]{6}$/i.test(fields.primaryColor) ? fields.primaryColor : '#4f46e5'}
								oninput={(event) => (fields.primaryColor = event.currentTarget.value)}
							/>
							<Input id="brand-primary" bind:value={fields.primaryColor} placeholder="#4f46e5" spellcheck="false" class="font-mono text-sm" />
						</div>
						{#if issues.primaryColor}<Field.Error>{issues.primaryColor}</Field.Error>{/if}
					</Field.Field>
					<Field.Field data-invalid={issues.backgroundColor ? true : undefined}>
						<Field.Label for="brand-background">Background</Field.Label>
						<div class="flex gap-2">
							<input
								type="color"
								aria-label="Pick the background colour"
								class="h-9 w-10 shrink-0 cursor-pointer rounded-md border bg-transparent p-1"
								value={/^#[0-9a-f]{6}$/i.test(fields.backgroundColor) ? fields.backgroundColor : '#f8fafc'}
								oninput={(event) => (fields.backgroundColor = event.currentTarget.value)}
							/>
							<Input id="brand-background" bind:value={fields.backgroundColor} placeholder="#f8fafc" spellcheck="false" class="font-mono text-sm" />
						</div>
						{#if issues.backgroundColor}<Field.Error>{issues.backgroundColor}</Field.Error>{/if}
					</Field.Field>
				</div>
				<Field.Field data-invalid={issues.logoUrl ? true : undefined}>
					<Field.Label for="brand-logo">Logo URL</Field.Label>
					<Input id="brand-logo" type="url" bind:value={fields.logoUrl} placeholder="https://example.com/logo.svg" spellcheck="false" class="font-mono text-sm" />
					{#if issues.logoUrl}<Field.Error>{issues.logoUrl}</Field.Error>{:else}<Field.Description>An https:// image, shown up to 48 px tall. It is loaded by your users' browsers.</Field.Description>{/if}
				</Field.Field>
				{#if error}<p class="text-sm text-destructive" role="alert">{error}</p>{/if}
			</Field.Group>
			<div class="space-y-1.5">
				<p class="text-xs font-medium text-muted-foreground">Preview: sign-in page</p>
				<div class="h-[460px] overflow-hidden rounded-md border" inert aria-label="Preview of the hosted sign-in page">
					<PoolShell theme={shown} name={pool.name} issuer={pool.issuer} preview>
						<div class="pool-field">
							<label for="preview-email">Email</label>
							<input id="preview-email" type="email" placeholder="you@example.com" tabindex="-1" />
						</div>
						<div class="pool-field">
							<label for="preview-password">Password</label>
							<input id="preview-password" type="password" value="password" tabindex="-1" />
						</div>
						<button class="pool-submit" type="button" tabindex="-1">Sign in</button>
						<div class="pool-alt">
							{#if pool.signupMode === 'open'}New here? <a href="#preview" tabindex="-1">Create an account</a>{:else}Invite only{/if}
						</div>
					</PoolShell>
				</div>
			</div>
		</div>
		<Dialog.Footer>
			<Dialog.Close>{#snippet child({ props })}<Button {...props} variant="outline">Cancel</Button>{/snippet}</Dialog.Close>
			<Button onclick={save} disabled={saving || !parsed.success}>
				{#if saving}<Spinner />{/if}Save branding
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
