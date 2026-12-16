<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { onMount } from 'svelte';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import FingerprintIcon from '@lucide/svelte/icons/fingerprint';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import LaptopIcon from '@lucide/svelte/icons/laptop';
	import LinkIcon from '@lucide/svelte/icons/link';
	import MonitorSmartphoneIcon from '@lucide/svelte/icons/monitor-smartphone';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import UserRoundIcon from '@lucide/svelte/icons/user-round';
	import { toast } from '#lib/inbox/toast.js';
	import { authClient } from '#lib/auth-client.js';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { askVerify } from '#lib/verify.svelte.js';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import GitHubMark from '#lib/components/yoal/GitHubMark.svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import * as Avatar from '#lib/components/ui/avatar/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Item from '#lib/components/ui/item/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import { formatDate, formatDateTime, formatRelative, shortId } from '../../_lib/format.js';
	import type { PageProps } from './$types';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';

	interface AccountFormResult {
		fieldErrors?: Record<string, string>;
	}

	let { data, form }: PageProps = $props();
	const result = $derived(form as AccountFormResult | null);

	const otherSessions = $derived(data.sessions.filter((session) => !session.current));

	let profileOpen = $state(false);
	let passwordOpen = $state(false);
	let removeTotpOpen = $state(false);
	let passkeyOpen = $state(false);
	let passkeyName = $state('');
	let passkeyPending = $state(false);
	let passkeyError = $state('');
	let passkeySupported = $state<boolean | null>(null);
	let locking = $state(false);

	onMount(() => {
		passkeySupported = 'PublicKeyCredential' in window;
	});

	async function addPasskey(event: SubmitEvent) {
		event.preventDefault();
		if (passkeySupported !== true || passkeyPending) return;
		passkeyPending = true;
		passkeyError = '';
		try {
			const { error } = await authClient.passkey.addPasskey({
				name: passkeyName.trim() || undefined
			});
			if (error) {
				passkeyError = error.message ?? 'Could not add the passkey.';
				return;
			}
			passkeyName = '';
			passkeyOpen = false;
			toast.success('Passkey added.');
			await invalidateAll();
		} catch (error) {
			passkeyError = error instanceof Error ? error.message : 'Could not add the passkey.';
		} finally {
			passkeyPending = false;
		}
	}

	const initials = $derived(
		data.user.name
			.split(/\s+/)
			.filter(Boolean)
			.slice(0, 2)
			.map((part) => part[0]?.toUpperCase() ?? '')
			.join('') || '?'
	);

	function revokeSession(session: { id: string; device: string }) {
		askConfirm({
			title: `Sign out ${session.device}?`,
			description: 'That device is signed out immediately.',
			confirmLabel: 'Sign out device',
			tone: 'danger',
			action: '?/revokeSession',
			fields: { sessionId: session.id }
		});
	}

	function revokeOthers() {
		askConfirm({
			title: `Sign out ${otherSessions.length} other ${otherSessions.length === 1 ? 'session' : 'sessions'}?`,
			description: 'Every browser and CLI session except this one is signed out immediately.',
			confirmLabel: 'Sign out others',
			tone: 'danger',
			action: '?/revokeOtherSessions'
		});
	}

	function disableTotp() {
		// With a password, Better Auth wants it re-entered before removing the app.
		if (data.hasPassword) {
			removeTotpOpen = true;
			return;
		}
		askConfirm({
			title: 'Remove the authenticator app?',
			description: data.twoFactor.requiredForRole
				? 'Codes from the app stop working. As an owner you will need a passkey (or to set up an app again) in your next session.'
				: 'Codes from the app stop working, and the backup codes are discarded.',
			confirmLabel: 'Remove app',
			tone: 'danger',
			action: '?/disableTotp'
		});
	}

	const factorLabels: Record<string, string> = {
		passkey: 'a passkey',
		totp: 'an authenticator code',
		'backup-code': 'a backup code'
	};

	function removePasskey(passkey: { id: string; name: string }) {
		askConfirm({
			title: `Remove ${passkey.name}?`,
			description: 'You will no longer be able to sign in with this passkey.',
			confirmLabel: 'Remove passkey',
			tone: 'danger',
			action: '?/deletePasskey',
			fields: { passkeyId: passkey.id }
		});
	}

	async function lock() {
		if (locking) return;
		locking = true;
		try {
			await runAction('?/lockStepUp');
		} finally {
			locking = false;
		}
	}

	function verifyNow() {
		void askVerify({ action: 'Verify this session' });
	}
</script>

<svelte:head>
	<title>Profile & sign-in · Settings · Yoal</title>
</svelte:head>

<SettingsHeader id="account" />

<div class="space-y-5">
	<Card.Root>
		<Card.Content class="flex flex-wrap items-center gap-4">
			<Avatar.Root class="size-14">
				<Avatar.Fallback class="text-lg font-medium">{initials}</Avatar.Fallback>
			</Avatar.Root>
			<div class="min-w-0 flex-1 basis-56 space-y-1">
				<p class="text-lg font-semibold tracking-tight">{data.user.name}</p>
				<div class="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
					<span class="break-all">{data.user.email}</span>
					{#if data.user.emailVerified}
						<Badge variant="success">verified</Badge>
					{:else}
						<Badge variant="warning">unverified</Badge>
					{/if}
					<Badge variant="outline" class="capitalize">{data.role}</Badge>
				</div>
			</div>
			<Button variant="outline" onclick={() => (profileOpen = true)}
				><PencilIcon />Edit profile</Button
			>
		</Card.Content>
		<Card.Footer class="flex-wrap justify-between gap-2 text-xs text-muted-foreground">
			<span
				>Member since {formatDate(data.user.createdAt)} · email and role are managed by an owner</span
			>
			<span class="flex items-center gap-1 font-mono">
				{shortId(data.user.id, 16)}
				<CopyButton value={data.user.id} label="Copy user ID" iconOnly />
			</span>
		</Card.Footer>
	</Card.Root>

	<Card.Root class="gap-0 py-0">
		<Card.Header class="border-b py-4">
			<Card.Title class="flex items-center gap-2">
				<LaptopIcon class="size-4 text-muted-foreground" />Active sessions
				{#if !data.sessionsError}<Badge variant="neutral" class="font-mono"
						>{data.sessions.length}</Badge
					>{/if}
			</Card.Title>
			<Card.Description>
				Every browser or CLI session signed in as you. Revoke anything you do not recognise.
			</Card.Description>
			{#if otherSessions.length > 0}
				<Card.Action class="self-center">
					<Button variant="outline" onclick={revokeOthers}>Sign out other sessions</Button>
				</Card.Action>
			{/if}
		</Card.Header>
		<Card.Content class="px-0">
			{#if data.sessionsError}
				<div class="p-4">
					<Alert.Root variant="warning">
						<TriangleAlertIcon />
						<Alert.Description>{data.sessionsError}</Alert.Description>
					</Alert.Root>
				</div>
			{:else if data.sessions.length === 0}
				<div class="p-4">
					<EmptyState
						icon={LaptopIcon}
						compact
						title="No active sessions"
						description="Sessions appear here after you sign in on a browser or approve a CLI login."
					/>
				</div>
			{:else}
				<Table.Root>
					<Table.Header>
						<Table.Row>
							<Table.Head class="pl-4">Device</Table.Head>
							<Table.Head class="hidden sm:table-cell">IP address</Table.Head>
							<Table.Head class="hidden md:table-cell">Signed in</Table.Head>
							<Table.Head class="hidden lg:table-cell">Last seen</Table.Head>
							<Table.Head class="w-0 pr-4"><span class="sr-only">Actions</span></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.sessions as session (session.id)}
							<Table.Row class={session.current ? 'bg-success/5 hover:bg-success/5' : ''}>
								<Table.Cell class="pl-4">
									<div class="flex items-center gap-3">
										<span
											class="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
										>
											<MonitorSmartphoneIcon class="size-4" />
										</span>
										<div class="min-w-0">
											<p class="flex items-center gap-2 font-medium">
												{session.device}
												{#if session.current}<Badge variant="success">this device</Badge>{/if}
											</p>
											<p
												class="max-w-xs truncate text-xs text-muted-foreground"
												title={session.userAgent ?? 'No user agent reported'}
											>
												{session.userAgent ?? 'No user agent reported'}
											</p>
											<p class="text-xs text-muted-foreground lg:hidden">
												Last seen {session.lastActiveAt ? formatRelative(session.lastActiveAt) : 'unknown'}
											</p>
										</div>
									</div>
								</Table.Cell>
								<Table.Cell class="hidden font-mono text-xs text-muted-foreground sm:table-cell">
									{session.ipAddress ?? '—'}
								</Table.Cell>
								<Table.Cell class="hidden text-xs text-muted-foreground md:table-cell">
									{formatDateTime(session.createdAt)}
								</Table.Cell>
								<Table.Cell class="hidden text-xs text-muted-foreground lg:table-cell">
									<span title={formatDateTime(session.lastActiveAt)}>
										{session.lastActiveAt ? formatRelative(session.lastActiveAt) : '—'}
									</span>
								</Table.Cell>
								<Table.Cell class="pr-4">
									{#if !session.current}
										<Button variant="ghost-danger" size="sm" onclick={() => revokeSession(session)}>
											Revoke
										</Button>
									{/if}
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			{/if}
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title class="flex items-center gap-2">
				<KeyRoundIcon class="size-4 text-muted-foreground" />Password
				<Badge variant={data.hasPassword ? 'success' : 'neutral'}>{data.hasPassword ? 'set' : 'not set'}</Badge>
			</Card.Title>
			<Card.Description>
				Sign in with {data.user.email} and a password. Works anywhere, including over plain HTTP
				where passkeys can’t.{#if data.twoFactor.requiredForRole}
					Owners still need a passkey or authenticator code each session.{/if}
			</Card.Description>
			<Card.Action>
				<Button size="sm" variant="outline" onclick={() => (passwordOpen = true)}>
					{data.hasPassword ? 'Change password' : 'Set password'}
				</Button>
			</Card.Action>
		</Card.Header>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title class="flex items-center gap-2">
				<ShieldCheckIcon class="size-4 text-muted-foreground" />Two-factor authentication
				{#if data.twoFactor.requiredForRole}<Badge variant="info">required for owners</Badge>{/if}
			</Card.Title>
			<Card.Description>
				A passkey counts as a second factor. An authenticator app adds one-time codes for when you
				sign in with a password, GitHub or an email link.
			</Card.Description>
			<Card.Action>
				{#if data.twoFactor.totpEnabled}
					<Button size="sm" variant="ghost-danger" onclick={disableTotp}>Remove app</Button>
				{:else}
					<Button
						size="sm"
						variant="outline"
						href="/two-factor?setup=1&redirect=%2Fsettings%2Faccount"><PlusIcon />Set up app</Button
					>
				{/if}
			</Card.Action>
		</Card.Header>
		<Card.Content class="flex flex-wrap gap-2 text-sm">
			<Badge variant={data.twoFactor.totpEnabled ? 'success' : 'neutral'}>
				Authenticator app {data.twoFactor.totpEnabled ? 'on' : 'off'}
			</Badge>
			<Badge variant={data.passkeys.length > 0 ? 'success' : 'neutral'}>
				{data.passkeys.length}
				{data.passkeys.length === 1 ? 'passkey' : 'passkeys'}
			</Badge>
			{#if data.twoFactor.sessionFactor}
				<span class="self-center text-xs text-muted-foreground">
					This session was verified with {factorLabels[data.twoFactor.sessionFactor] ??
						'a second factor'}.
				</span>
			{/if}
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title class="flex items-center gap-2">
				<ShieldCheckIcon class="size-4 text-muted-foreground" />Step-up verification
				{#if data.stepUp?.fresh}
					<Badge variant="success">verified</Badge>
				{:else}
					<Badge variant="neutral">not verified</Badge>
				{/if}
			</Card.Title>
			<Card.Description>
				Sensitive actions ask you to prove it’s you again, then stay unlocked for 30 minutes on
				this session. Locking ends that early.
			</Card.Description>
			<Card.Action>
				{#if data.stepUp?.fresh}
					<Button size="sm" variant="outline" disabled={locking} onclick={lock}>
						{#if locking}<Spinner />{/if}Lock now
					</Button>
				{:else}
					<Button size="sm" variant="outline" onclick={verifyNow}>Verify now</Button>
				{/if}
			</Card.Action>
		</Card.Header>
		<Card.Content class="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
			{#if data.stepUp?.fresh}
				<span>
					Verified with a {data.stepUp.class === 'strong' ? 'strong factor' : 'password or email code'} ·
					{data.stepUp.minutesLeft} min left
				</span>
			{:else}
				<span>
					The next sensitive action will ask for
					{data.stepUp?.strongest === 'strong' ? 'your passkey or authenticator code' : 'your password or an email code'}.
				</span>
			{/if}
		</Card.Content>
	</Card.Root>

	<div class="grid items-start gap-5 lg:grid-cols-2">
		<Card.Root>
			<Card.Header>
				<Card.Title class="flex items-center gap-2">
					<FingerprintIcon class="size-4 text-muted-foreground" />Passkeys
				</Card.Title>
				<Card.Description
					>Phishing-resistant sign-in with your device, fingerprint or security key.</Card.Description
				>
				<Card.Action>
					<Button size="sm" variant="outline" onclick={() => (passkeyOpen = true)}>
						<PlusIcon />Add
					</Button>
				</Card.Action>
			</Card.Header>
			<Card.Content>
				{#if data.passkeysError}
					<Alert.Root variant="warning">
						<TriangleAlertIcon />
						<Alert.Description>{data.passkeysError}</Alert.Description>
					</Alert.Root>
				{:else if data.passkeys.length === 0}
					<EmptyState
						icon={FingerprintIcon}
						compact
						title="No passkeys yet"
						description="Add one so you can sign in without an email link or GitHub."
					/>
				{:else}
					<Item.Group class="gap-2">
						{#each data.passkeys as passkey (passkey.id)}
							<Item.Root variant="outline" size="sm">
								<Item.Media variant="icon"><FingerprintIcon /></Item.Media>
								<Item.Content>
									<Item.Title>
										{passkey.name}
										{#if passkey.backedUp}<Badge variant="info">synced</Badge>{/if}
									</Item.Title>
									<Item.Description>
										{passkey.authenticator ?? passkey.deviceType} · added {formatDate(
											passkey.createdAt
										)}
									</Item.Description>
								</Item.Content>
								<Item.Actions>
									<Button variant="ghost-danger" size="sm" onclick={() => removePasskey(passkey)}
										>Remove</Button
									>
								</Item.Actions>
							</Item.Root>
						{/each}
					</Item.Group>
				{/if}
			</Card.Content>
		</Card.Root>

		<Card.Root>
			<Card.Header>
				<Card.Title class="flex items-center gap-2">
					<LinkIcon class="size-4 text-muted-foreground" />Linked sign-in methods
				</Card.Title>
				<Card.Description>External accounts connected to your Yoal identity.</Card.Description>
			</Card.Header>
			<Card.Content>
				{#if data.accountsError}
					<Alert.Root variant="warning">
						<TriangleAlertIcon />
						<Alert.Description>{data.accountsError}</Alert.Description>
					</Alert.Root>
				{:else if data.accounts.length === 0}
					<EmptyState
						icon={LinkIcon}
						compact
						title="No linked accounts"
						description="You signed in with a passkey or email link. An owner can connect GitHub if needed."
					/>
				{:else}
					<Item.Group class="gap-2">
						{#each data.accounts as account (account.id)}
							<Item.Root variant="outline" size="sm">
								<Item.Media variant="icon">
									{#if account.provider.toLowerCase() === 'github'}<GitHubMark />{:else}<LinkIcon
										/>{/if}
								</Item.Media>
								<Item.Content class="min-w-0">
									<Item.Title class="capitalize">{account.provider}</Item.Title>
									<Item.Description class="truncate font-mono text-xs"
										>{account.providerId}</Item.Description
									>
								</Item.Content>
								<Item.Actions>
									<span class="text-xs text-muted-foreground"
										>linked {formatDate(account.createdAt)}</span
									>
								</Item.Actions>
							</Item.Root>
						{/each}
					</Item.Group>
				{/if}
			</Card.Content>
			<Card.Footer class="text-xs text-muted-foreground">
				Linking or unlinking providers is not available from the dashboard yet.
			</Card.Footer>
		</Card.Root>
	</div>
</div>

<FormDialog
	bind:open={profileOpen}
	icon={UserRoundIcon}
	title="Edit profile"
	description="Shown on members, invitations and the audit log."
	action="?/updateProfile"
	submitLabel="Save profile"
	size="sm"
>
	<Field.Field data-invalid={result?.fieldErrors?.name ? true : undefined}>
		<Field.Label for="profile-name">Display name</Field.Label>
		<Input
			id="profile-name"
			name="name"
			value={data.user.name}
			maxlength={80}
			required
			autocomplete="name"
			aria-invalid={result?.fieldErrors?.name ? 'true' : undefined}
		/>
		{#if result?.fieldErrors?.name}<Field.Error>{result.fieldErrors.name}</Field.Error>{/if}
	</Field.Field>
</FormDialog>

<FormDialog
	bind:open={passwordOpen}
	icon={KeyRoundIcon}
	title={data.hasPassword ? 'Change password' : 'Set a password'}
	description={data.hasPassword
		? 'Every other device is signed out.'
		: 'At least 12 characters. A password manager helps.'}
	action={data.hasPassword ? '?/changePassword' : '?/setPassword'}
	submitLabel={data.hasPassword ? 'Change password' : 'Set password'}
	size="sm"
>
	<input type="email" name="username" autocomplete="username" value={data.user.email} hidden />
	{#if data.hasPassword}
		<Field.Field data-invalid={result?.fieldErrors?.currentPassword ? true : undefined}>
			<Field.Label for="current-password">Current password</Field.Label>
			<Input
				id="current-password"
				name="currentPassword"
				type="password"
				autocomplete="current-password"
				required
				aria-invalid={result?.fieldErrors?.currentPassword ? 'true' : undefined}
			/>
		</Field.Field>
	{/if}
	<Field.Field data-invalid={result?.fieldErrors?.newPassword ? true : undefined}>
		<Field.Label for="new-password">New password</Field.Label>
		<Input
			id="new-password"
			name="newPassword"
			type="password"
			autocomplete="new-password"
			minlength={12}
			maxlength={128}
			required
			aria-invalid={result?.fieldErrors?.newPassword ? 'true' : undefined}
		/>
		{#if result?.fieldErrors?.newPassword}<Field.Error>{result.fieldErrors.newPassword}</Field.Error>{/if}
	</Field.Field>
	<Field.Field>
		<Field.Label for="confirm-password">Confirm new password</Field.Label>
		<Input
			id="confirm-password"
			name="confirmPassword"
			type="password"
			autocomplete="new-password"
			minlength={12}
			maxlength={128}
			required
		/>
	</Field.Field>
</FormDialog>

<FormDialog
	bind:open={removeTotpOpen}
	icon={ShieldCheckIcon}
	title="Remove the authenticator app?"
	description={data.twoFactor.requiredForRole
		? 'Codes from the app stop working. As an owner you will need a passkey (or to set up an app again) in your next session.'
		: 'Codes from the app stop working, and the backup codes are discarded.'}
	action="?/disableTotp"
	submitLabel="Remove app"
	submitVariant="destructive"
	size="sm"
>
	<Field.Field>
		<Field.Label for="remove-totp-password">Your password</Field.Label>
		<Input id="remove-totp-password" name="password" type="password" autocomplete="current-password" required />
	</Field.Field>
</FormDialog>

<Dialog.Root bind:open={passkeyOpen}>
	<Dialog.Content class="sm:max-w-sm">
		<Dialog.Header class="flex-row items-start gap-3.5">
			<span
				class="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
			>
				<FingerprintIcon class="size-4" />
			</span>
			<div class="space-y-1.5">
				<Dialog.Title>Add a passkey</Dialog.Title>
				<Dialog.Description
					>Your browser will ask for your fingerprint, face or security key.</Dialog.Description
				>
			</div>
		</Dialog.Header>
		<form class="grid gap-5" onsubmit={addPasskey}>
			{#if passkeyError}
				<Alert.Root variant="destructive">
					<CircleAlertIcon />
					<Alert.Description>{passkeyError}</Alert.Description>
				</Alert.Root>
			{:else if passkeySupported === false}
				<Alert.Root variant="warning">
					<TriangleAlertIcon />
					<Alert.Description>
						This browser does not support passkeys. Try a recent version of Chrome, Safari or
						Firefox.
					</Alert.Description>
				</Alert.Root>
			{/if}
			<Field.Field>
				<Field.Label for="passkey-name">Name</Field.Label>
				<Input
					id="passkey-name"
					bind:value={passkeyName}
					maxlength={64}
					placeholder="Work laptop"
					autocomplete="off"
				/>
				<Field.Description>Only a label for this list.</Field.Description>
			</Field.Field>
			<Dialog.Footer>
				<Dialog.Close>
					{#snippet child({ props })}<Button variant="outline" {...props}>Cancel</Button>{/snippet}
				</Dialog.Close>
				<Button type="submit" disabled={passkeySupported !== true || passkeyPending}>
					{#if passkeyPending}<Spinner />Waiting for device…{:else}<FingerprintIcon />Add passkey{/if}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
