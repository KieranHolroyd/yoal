<script lang="ts">
	import { enhance, type SubmitFunction } from '$app/forms';
	import BanIcon from '@lucide/svelte/icons/ban';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleQuestionMarkIcon from '@lucide/svelte/icons/circle-question-mark';
	import ClipboardCheckIcon from '@lucide/svelte/icons/clipboard-check';
	import ClockIcon from '@lucide/svelte/icons/clock';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import LockIcon from '@lucide/svelte/icons/lock';
	import NetworkIcon from '@lucide/svelte/icons/network';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import UserRoundIcon from '@lucide/svelte/icons/user-round';
	import UsersIcon from '@lucide/svelte/icons/users';
	import XIcon from '@lucide/svelte/icons/x';
	import type { Decision, GrantEvaluation, Permission, ScopeRef } from '@yoal/contracts';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { notify } from '#lib/actions.js';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import { Badge, type BadgeVariant } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { errorText, fetchJson } from '#lib/query.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import SecretDialog from '#lib/components/yoal/SecretDialog.svelte';
	import { formatDateTime } from '../../_lib/format.js';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';
	import type { SectionId } from '../_lib/sections.js';
	import type { PageProps } from './$types';

	type PrincipalType = 'user' | 'group' | 'serviceAccount';
	type ScopeType = 'org' | 'project' | 'environment';

	interface IssuedTokenResult {
		accessToken: string;
		tokenType: string;
		expiresIn: number;
		audience: string;
		accountName: string;
	}

	interface CreatedKeyResult {
		id: string;
		name: string;
		key: string;
		start: string;
		principalType: string;
		principalId: string;
		expiresAt: number | null;
	}

	interface AccessFormResult {
		message?: string;
		success?: string;
		fieldErrors?: Record<string, string>;
		issuedToken?: IssuedTokenResult;
		createdKey?: CreatedKeyResult;
	}

	/**
	 * Roles & access, as three pages under People & access. They share one load and one set of
	 * actions (each route re-exports them), and each shows only its own panels: who can do what
	 * (`roles`), asking for access and checking it (`requests`), and sign-ins for machines
	 * (`accounts`).
	 */
	let { data, form, view }: Pick<PageProps, 'data' | 'form'> & { view: keyof typeof VIEW_SECTION } =
		$props();
	const VIEW_SECTION = {
		roles: 'access',
		requests: 'access-requests',
		accounts: 'service-accounts'
	} as const satisfies Record<string, SectionId>;
	const actionResult = $derived(form as AccessFormResult | null);

	let createRoleOpen = $state(false);
	let bindingOpen = $state(false);
	let createGroupOpen = $state(false);
	let guardrailOpen = $state(false);
	let requestOpen = $state(false);
	let reviewOpen = $state(false);
	let federationOpen = $state(false);
	let tokenOpen = $state(false);
	let keyOpen = $state(false);

	let tokenAccount = $state('');
	let tokenTtl = $state('3600');
	let keyAccount = $state('');
	let keySecretOpen = $state(false);
	let tokenSecretOpen = $state(false);
	let issuedToken = $state<IssuedTokenResult | null>(null);
	let createdKey = $state<CreatedKeyResult | null>(null);

	$effect(() => {
		if (actionResult?.issuedToken) {
			issuedToken = actionResult.issuedToken;
			tokenSecretOpen = true;
			tokenOpen = false;
		}
		if (actionResult?.createdKey) {
			createdKey = actionResult.createdKey;
			keySecretOpen = true;
			keyOpen = false;
		}
	});
	$effect(() => {
		// Never keep a one-time secret in memory after its dialog closes.
		if (!tokenSecretOpen) issuedToken = null;
		if (!keySecretOpen) createdKey = null;
	});

	let guardrailScopeType = $state<'org' | 'project'>('org');
	let guardrailScopeProject = $state('');

	let requestScopeType = $state<ScopeType>('org');
	let requestScopeProject = $state('');
	let requestScopeEnvironment = $state('');

	let reviewScopeType = $state<ScopeType>('org');
	let reviewScopeProject = $state('');
	let reviewScopeEnvironment = $state('');

	let bindingPrincipalType = $state<PrincipalType>('user');
	let bindingScopeType = $state<ScopeType>('org');
	let bindingProject = $state('');
	let bindingEnvironment = $state('');

	let explainPermission = $state('');
	let explainResourceType = $state<ScopeType>('org');
	let explainProject = $state('');
	let explainEnvironment = $state('');
	let explainLoading = $state(false);
	let explainError = $state('');
	let explainResult = $state<Decision | null>(null);

	let addingMember = $state<string | null>(null);

	const roleById = $derived(new Map(data.roles.map((role) => [role.id, role])));
	const memberById = $derived(new Map(data.members.map((member) => [member.userId, member])));
	const groupById = $derived(new Map(data.groups.map((group) => [group.id, group])));
	const projectById = $derived(new Map(data.projects.map((project) => [project.id, project])));
	const bindingById = $derived(new Map(data.bindings.map((binding) => [binding.id, binding])));
	const serviceAccountById = $derived(
		new Map(data.serviceAccounts.map((account) => [account.id, account]))
	);
	const serviceAccountKeyRows = $derived(
		data.serviceAccounts.flatMap((account) =>
			(data.serviceAccountKeys[account.id] ?? []).map((key) => ({
				...key,
				accountName: account.name
			}))
		)
	);
	const riskByPermission = $derived(
		new Map(
			data.catalog.flatMap((group) =>
				group.permissions.map((entry) => [entry.permission, entry.risk] as const)
			)
		)
	);

	const PRINCIPAL_LABELS: Record<PrincipalType, string> = {
		user: 'User',
		group: 'Group',
		serviceAccount: 'Service account'
	};

	const REASONS: Record<string, string> = {
		binding: 'A binding grants it at a scope that covers this resource.',
		'no-binding': 'No binding grants it at a scope that covers this resource.',
		expired: 'A binding mentions it, but that binding has expired.',
		condition: 'A binding mentions it, but its condition does not hold right now.',
		restricted: 'A credential restriction removes it.',
		guardrail: 'A guardrail denies it, and a deny beats every allow.'
	};

	function riskVariant(risk: string | undefined): BadgeVariant {
		switch (risk) {
			case 'read':
				return 'neutral';
			case 'destructive':
				return 'danger';
			case 'secret':
				return 'warning';
			case 'admin':
				return 'brand';
			default:
				return 'outline';
		}
	}

	function outcomeVariant(outcome: GrantEvaluation['outcome']): BadgeVariant {
		switch (outcome) {
			case 'allow':
				return 'success';
			case 'expired':
				return 'neutral';
			case 'condition':
				return 'warning';
			case 'restricted':
				return 'danger';
			default:
				return 'outline';
		}
	}

	function roleName(roleId: string): string {
		return roleById.get(roleId)?.name ?? roleId;
	}

	function memberName(userId: string): string {
		return memberById.get(userId)?.name ?? userId;
	}

	function principalName(binding: { principalType: PrincipalType; principalId: string }): string {
		if (binding.principalType === 'user') return memberName(binding.principalId);
		if (binding.principalType === 'group')
			return groupById.get(binding.principalId)?.name ?? binding.principalId;
		return binding.principalId;
	}

	function projectName(projectId: string): string {
		return projectById.get(projectId)?.name ?? projectId;
	}

	function environmentName(projectId: string, environmentId: string): string {
		return (
			projectById.get(projectId)?.environments.find((entry) => entry.id === environmentId)?.name ??
			environmentId
		);
	}

	function scopeLabel(scope: ScopeRef): string {
		switch (scope.type) {
			case 'platform':
				return 'Platform';
			case 'org':
				return 'Whole organisation';
			case 'project':
				return `Project ${projectName(scope.id)}`;
			case 'environment':
				return `Environment ${environmentName(scope.projectId, scope.id)} · ${projectName(
					scope.projectId
				)}`;
			default:
				return `${scope.type} ${scope.id}`;
		}
	}

	function viaLabel(via: string | undefined): string {
		if (!via) return 'No binding or guardrail matched';
		const binding = bindingById.get(via);
		if (!binding) return `Guardrail ${via}`;
		return `${roleName(binding.roleId)} via ${principalName(binding)}`;
	}

	function availableMembers(groupId: string) {
		const current = new Set((data.groupMembers[groupId] ?? []).map((member) => member.userId));
		return data.members.filter((member) => !current.has(member.userId));
	}

	/** Coarse "in 3d" for an expiry; the exact time sits beside it. */
	function timeUntil(at: number): string {
		const seconds = Math.max(0, Math.round((at - data.now) / 1000));
		if (seconds < 60) return 'in under a minute';
		if (seconds < 3600) return `in ${Math.floor(seconds / 60)}m`;
		if (seconds < 86_400) return `in ${Math.floor(seconds / 3600)}h`;
		return `in ${Math.floor(seconds / 86_400)}d`;
	}

	function durationLabel(seconds: number): string {
		if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
		return `${seconds / 3600}h`;
	}

	function requestStatusVariant(status: string): BadgeVariant {
		switch (status) {
			case 'approved':
				return 'success';
			case 'pending':
				return 'warning';
			case 'denied':
				return 'danger';
			default:
				return 'neutral';
		}
	}

	function reviewStatusVariant(status: string): BadgeVariant {
		return status === 'open' ? 'warning' : 'success';
	}

	function decisionVariant(decision: string | null): BadgeVariant {
		switch (decision) {
			case 'keep':
				return 'success';
			case 'revoke':
				return 'danger';
			case 'shorten':
				return 'warning';
			default:
				return 'outline';
		}
	}

	/** The audit rollup covers 30 days, so "unused" is deliberately conservative. */
	function usageLabel(item: { lastUsedAt: number | null; unusedDays: number | null }): string {
		if (item.lastUsedAt === null) return 'No use in 30 days';
		if (item.unusedDays === 0) return 'Used today';
		return `Used ${item.unusedDays}d ago`;
	}

	function conditionLabel(condition: { op: string } | null): string {
		if (!condition) return 'Always';
		switch (condition.op) {
			case 'credentialIn':
				return 'Only some credential kinds';
			case 'ipIn':
				return 'Only some networks';
			case 'environmentIn':
				return 'Only some environments';
			case 'before':
			case 'after':
				return 'Only in a time window';
			default:
				return condition.op;
		}
	}

	/** Enhance callback for the compact row forms: notify, then refresh the page data. */
	const submitThenNotify: SubmitFunction =
		() =>
		async ({ result, update }) => {
			notify(result);
			await update();
		};

	function deleteGuardrail(guardrail: { id: string; name: string }) {
		askConfirm({
			title: `Delete the ${guardrail.name} guardrail?`,
			description:
				'The deny rule stops applying at once. Roles and bindings are unaffected; any allow they granted becomes effective again.',
			confirmLabel: 'Delete guardrail',
			tone: 'danger',
			action: '?/deleteGuardrail',
			fields: { guardrailId: guardrail.id }
		});
	}

	function openRequest() {
		requestScopeType = 'org';
		requestScopeProject = '';
		requestScopeEnvironment = '';
		requestOpen = true;
	}

	function openReview() {
		reviewScopeType = 'org';
		reviewScopeProject = '';
		reviewScopeEnvironment = '';
		reviewOpen = true;
	}

	function openBinding() {
		bindingPrincipalType = 'user';
		bindingScopeType = 'org';
		bindingProject = '';
		bindingEnvironment = '';
		bindingOpen = true;
	}

	function openToken(accountId: string) {
		tokenAccount = accountId;
		tokenTtl = '3600';
		tokenOpen = true;
	}

	function openKey(accountId: string) {
		keyAccount = accountId || data.serviceAccounts[0]?.id || '';
		keyOpen = true;
	}

	function deleteFederationTrust(trust: { id: string; issuer: string }) {
		askConfirm({
			title: `Delete the trust for ${trust.issuer}?`,
			description:
				'The issuer can no longer exchange a token for that service account. Tokens already minted keep their remaining TTL.',
			confirmLabel: 'Delete trust',
			tone: 'danger',
			action: '?/deleteFederationTrust',
			fields: { trustId: trust.id }
		});
	}

	function revokeServiceAccountKey(key: { id: string; name: string; start: string }) {
		askConfirm({
			title: `Revoke ${key.name}?`,
			description: `Keys starting with ${key.start} stop authenticating at once. This cannot be undone.`,
			confirmLabel: 'Revoke key',
			tone: 'danger',
			action: '?/revokeServiceAccountKey',
			fields: { keyId: key.id }
		});
	}

	function deleteRole(role: { id: string; name: string }) {
		askConfirm({
			title: `Delete the ${role.name} role?`,
			description:
				'A role still bound to anyone cannot be deleted: remove every binding first. Built-in roles are fixed and cannot be removed.',
			confirmLabel: 'Delete role',
			tone: 'danger',
			action: '?/deleteRole',
			fields: { roleId: role.id }
		});
	}

	function removeBinding(binding: { id: string; roleId: string; principalId: string }) {
		askConfirm({
			title: 'Remove this binding?',
			description:
				'Access granted by this binding stops at once. Other bindings, including ones through a group, are unaffected.',
			confirmLabel: 'Remove binding',
			tone: 'danger',
			action: '?/removeBinding',
			fields: { bindingId: binding.id }
		});
	}

	function removeGroupMember(group: { id: string; name: string }, member: { userId: string }) {
		askConfirm({
			title: `Remove ${memberName(member.userId)} from ${group.name}?`,
			description:
				'They lose any access this group grants. A binding made directly to them is unaffected.',
			confirmLabel: 'Remove member',
			tone: 'danger',
			action: '?/removeGroupMember',
			fields: { groupId: group.id, userId: member.userId }
		});
	}

	async function explain() {
		if (!explainPermission) {
			explainError = 'Pick a permission to check.';
			explainResult = null;
			return;
		}
		explainLoading = true;
		explainError = '';
		try {
			const params = [
				['permission', explainPermission],
				['resourceType', explainResourceType]
			] as Array<[string, string]>;
			if (explainResourceType === 'project') {
				params.push(['resourceId', explainProject]);
			} else if (explainResourceType === 'environment') {
				params.push(['resourceId', explainEnvironment]);
				params.push(['environmentId', explainEnvironment]);
				params.push(['projectId', explainProject]);
			}
			const query = params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
			explainResult = await fetchJson<Decision>(`/api/v1/iam/explain?${query}`, {
				fallback: 'Could not explain that permission'
			});
		} catch (cause) {
			explainResult = null;
			explainError = errorText(cause);
		} finally {
			explainLoading = false;
		}
	}
</script>

<SettingsHeader id={VIEW_SECTION[view]} />

<div class="space-y-6">
	{#if view === 'roles'}
		<Panel
			title="Roles"
			icon={ShieldCheckIcon}
			count={data.roles.length}
			description="A role is a named set of permissions. Built-in roles are fixed; custom roles belong to this organisation."
			flush
		>
			{#snippet actions()}
				{#if data.accessCan.manageRoles}
					<Button size="sm" onclick={() => (createRoleOpen = true)}><PlusIcon />Create role</Button>
				{/if}
			{/snippet}

			<div class="divide-y">
				{#each data.roles as role (role.id)}
					<div class="px-4 py-4">
						<div class="flex flex-wrap items-start justify-between gap-3">
							<div class="min-w-0 space-y-1">
								<p class="flex flex-wrap items-center gap-2">
									<span class="font-mono text-sm font-medium">{role.name}</span>
									<Badge variant={role.builtIn ? 'neutral' : 'outline'}>
										{role.builtIn ? 'Built-in' : 'Custom'}
									</Badge>
									<Badge variant="secondary" class="tabular-nums">
										{role.permissions.length}
										{role.permissions.length === 1 ? 'permission' : 'permissions'}
									</Badge>
								</p>
								<p class="max-w-2xl text-xs text-pretty text-muted-foreground">
									{role.description || 'No description.'}
								</p>
							</div>
							{#if !role.builtIn && data.accessCan.manageRoles}
								<Button
									size="icon-sm"
									variant="ghost"
									aria-label="Delete the {role.name} role"
									onclick={() => deleteRole(role)}
								>
									<TrashIcon />
								</Button>
							{/if}
						</div>

						{#if role.builtIn}
							<details class="mt-2">
								<summary class="cursor-pointer text-xs text-muted-foreground">
									Show {role.permissions.length} permissions
								</summary>
								{@render permissionChips(role.permissions)}
							</details>
						{:else}
							{@render permissionChips(role.permissions)}
						{/if}
					</div>
				{/each}
			</div>

			{#snippet footer()}
				<span>
					Built-in roles are read-only. A custom role in use by a binding cannot be deleted: remove
					the binding first.
				</span>
			{/snippet}
		</Panel>

		<Panel
			title="Bindings"
			icon={UserRoundIcon}
			count={data.bindings.length}
			description="Who gets a role, and where. A user with only project bindings is a guest: they see only those projects."
			flush
		>
			{#snippet actions()}
				{#if data.accessCan.manageBindings}
					<Button size="sm" onclick={openBinding}><PlusIcon />Add binding</Button>
				{/if}
			{/snippet}

			{#if data.bindings.length === 0}
				<div class="p-4">
					<EmptyState
						icon={UserRoundIcon}
						compact
						title="No bindings yet"
						description="Members get their base role as an organisation binding automatically. Add a binding to grant a role to a person, group or service account at a project, environment or the whole organisation."
					>
						{#if data.accessCan.manageBindings}
							<Button size="sm" onclick={openBinding}><PlusIcon />Add a binding</Button>
						{/if}
					</EmptyState>
				</div>
			{:else}
				<Table.Root>
					<Table.Header class="bg-muted/45">
						<Table.Row>
							<Table.Head class="pl-4">Principal</Table.Head>
							<Table.Head>Role</Table.Head>
							<Table.Head class="hidden lg:table-cell">Scope</Table.Head>
							<Table.Head class="hidden md:table-cell">Expires</Table.Head>
							<Table.Head class="hidden xl:table-cell">Reason</Table.Head>
							<Table.Head class="w-0 pr-4"><span class="sr-only">Actions</span></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.bindings as binding (binding.id)}
							<Table.Row>
								<Table.Cell class="max-w-72 pl-4">
									<p class="flex flex-wrap items-center gap-1.5 text-sm font-medium">
										{principalName(binding)}
									</p>
									<p
										class="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
									>
										<Badge variant="outline">{PRINCIPAL_LABELS[binding.principalType]}</Badge>
										<span class="truncate font-mono" title={binding.principalId}
											>{binding.principalId}</span
										>
									</p>
								</Table.Cell>
								<Table.Cell>
									<span class="font-mono text-sm">{roleName(binding.roleId)}</span>
									<p class="mt-0.5 text-xs text-muted-foreground">
										{roleById.get(binding.roleId)?.builtIn ? 'Built-in' : 'Custom'}
									</p>
								</Table.Cell>
								<Table.Cell class="hidden lg:table-cell">
									<p class="text-sm">{scopeLabel(binding.scope)}</p>
								</Table.Cell>
								<Table.Cell class="hidden md:table-cell">
									{#if binding.expiresAt === null}
										<p class="text-sm text-muted-foreground">No expiry</p>
									{:else}
										<p class="text-sm">{formatDateTime(binding.expiresAt)}</p>
										<p class="mt-0.5 text-xs text-muted-foreground">
											{#if binding.expiresAt <= data.now}
												<Badge variant="danger">Expired</Badge>
											{:else}
												{timeUntil(binding.expiresAt)}
											{/if}
										</p>
									{/if}
								</Table.Cell>
								<Table.Cell class="hidden max-w-64 xl:table-cell">
									<p
										class="truncate text-xs text-muted-foreground"
										title={binding.reason ?? undefined}
									>
										{binding.reason || '—'}
									</p>
								</Table.Cell>
								<Table.Cell class="pr-4">
									{#if data.accessCan.manageBindings}
										<RowMenu label="Actions for the {principalName(binding)} binding">
											<DropdownMenu.Item
												variant="destructive"
												onSelect={() => removeBinding(binding)}
											>
												<TrashIcon />Remove binding
											</DropdownMenu.Item>
										</RowMenu>
									{/if}
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			{/if}

			{#snippet footer()}
				<span>
					Bindings are additive and scopes nest: an organisation binding covers every project,
					environment and resource. An expired binding grants nothing.
				</span>
			{/snippet}
		</Panel>

		<Panel
			title="Groups"
			icon={UsersIcon}
			count={data.groups.length}
			description="Grant access once to a team. Every member of a group inherits the roles bound to it."
			flush
		>
			{#snippet actions()}
				{#if data.accessCan.manageGroups}
					<Button size="sm" onclick={() => (createGroupOpen = true)}
						><PlusIcon />Create group</Button
					>
				{/if}
			{/snippet}

			{#if data.groups.length === 0}
				<div class="p-4">
					<EmptyState
						icon={UsersIcon}
						compact
						title="No groups yet"
						description="Create a group, add members, then bind a role to the group. SCIM and SSO can also sync groups from your identity provider."
					>
						{#if data.accessCan.manageGroups}
							<Button size="sm" onclick={() => (createGroupOpen = true)}
								><PlusIcon />Create a group</Button
							>
						{/if}
					</EmptyState>
				</div>
			{:else}
				<div class="divide-y">
					{#each data.groups as group (group.id)}
						{@const members = data.groupMembers[group.id] ?? []}
						{@const available = availableMembers(group.id)}
						<div class="space-y-3 px-4 py-4">
							<div class="flex flex-wrap items-start justify-between gap-3">
								<div class="min-w-0 space-y-1">
									<p class="flex flex-wrap items-center gap-2">
										<span class="text-sm font-medium">{group.name}</span>
										<Badge variant={group.source === 'local' ? 'outline' : 'info'}>
											{group.source === 'local'
												? 'Local'
												: `Managed by ${group.source.toUpperCase()}`}
										</Badge>
										<Badge variant="secondary" class="tabular-nums">
											{members.length}
											{members.length === 1 ? 'member' : 'members'}
										</Badge>
									</p>
									<p class="max-w-2xl text-xs text-pretty text-muted-foreground">
										{group.description || 'No description.'}
									</p>
								</div>
							</div>

							{#if members.length === 0}
								<p class="text-xs text-muted-foreground">No members yet.</p>
							{:else}
								<ul class="flex flex-wrap gap-1.5">
									{#each members as member (member.userId)}
										<li>
											<span
												class="inline-flex items-center gap-1 rounded-4xl border bg-muted/40 py-0.5 pr-1 pl-2 text-xs"
											>
												<span>{member.name}</span>
												{#if data.accessCan.manageGroups && group.source === 'local'}
													<Button
														size="icon-xs"
														variant="ghost"
														aria-label="Remove {member.name} from {group.name}"
														onclick={() => removeGroupMember(group, member)}
													>
														<XIcon />
													</Button>
												{/if}
											</span>
										</li>
									{/each}
								</ul>
							{/if}

							{#if data.accessCan.manageGroups && group.source === 'local'}
								{#if available.length > 0}
									<form
										method="POST"
										action="?/addGroupMember"
										class="flex flex-wrap items-end gap-2"
										use:enhance={() => {
											addingMember = group.id;
											return async ({ result, update }) => {
												notify(result);
												await update({ reset: true });
												addingMember = null;
											};
										}}
									>
										<input type="hidden" name="groupId" value={group.id} />
										<div class="grid gap-1 text-xs text-muted-foreground">
											<label for="add-member-{group.id}">Add a member</label>
											<NativeSelect.Root
												id="add-member-{group.id}"
												name="userId"
												required
												class="w-56"
											>
												<NativeSelect.Option value="">Pick a member</NativeSelect.Option>
												{#each available as member (member.userId)}
													<NativeSelect.Option value={member.userId}>
														{member.email ? `${member.name} (${member.email})` : member.name}
													</NativeSelect.Option>
												{/each}
											</NativeSelect.Root>
										</div>
										<Button
											type="submit"
											size="sm"
											variant="outline"
											disabled={addingMember === group.id}
										>
											<PlusIcon />{addingMember === group.id ? 'Adding…' : 'Add'}
										</Button>
									</form>
								{:else}
									<p class="text-xs text-muted-foreground">
										Every member of this organisation is already in the group.
									</p>
								{/if}
							{/if}
						</div>
					{/each}
				</div>
			{/if}

			{#snippet footer()}
				<span>
					Group membership follows the group's bindings. Groups synced from SCIM or SSO are
					read-only here.
				</span>
			{/snippet}
		</Panel>

		<Panel
			title="Guardrails"
			icon={LockIcon}
			count={data.guardrails.length}
			description="Deny rules that beat every allow. They are organisation- or project-wide, and a role editor cannot undo them."
			flush
		>
			{#snippet actions()}
				{#if data.accessCan.manageGuardrails}
					<Button size="sm" onclick={() => (guardrailOpen = true)}
						><PlusIcon />Create guardrail</Button
					>
				{/if}
			{/snippet}

			{#if data.guardrails.length === 0}
				<div class="p-4">
					<EmptyState
						icon={LockIcon}
						compact
						title="No guardrails yet"
						description="Start from a template such as “No secrets to robots” to stop machine principals revealing credentials, or “Production needs a human” to keep deployment promotion interactive."
					>
						{#if data.accessCan.manageGuardrails}
							<Button size="sm" onclick={() => (guardrailOpen = true)}
								><PlusIcon />Create a guardrail</Button
							>
						{/if}
					</EmptyState>
				</div>
			{:else}
				<div class="divide-y">
					{#each data.guardrails as guardrail (guardrail.id)}
						<div class="space-y-2 px-4 py-4">
							<div class="flex flex-wrap items-start justify-between gap-3">
								<div class="min-w-0 space-y-1">
									<p class="flex flex-wrap items-center gap-2">
										<span class="text-sm font-medium">{guardrail.name}</span>
										<Badge variant={guardrail.enabled ? 'success' : 'neutral'}>
											{guardrail.enabled ? 'Enabled' : 'Disabled'}
										</Badge>
										<Badge variant="outline">
											{guardrail.orgId === null ? 'Platform' : 'Organisation'}
										</Badge>
										<Badge variant="secondary">
											{guardrail.scope ? scopeLabel(guardrail.scope) : 'Every scope'}
										</Badge>
									</p>
									<p class="text-xs text-muted-foreground">
										Condition: {conditionLabel(guardrail.condition)}
									</p>
								</div>
								{#if data.accessCan.manageGuardrails && guardrail.orgId !== null}
									<div class="flex flex-wrap items-center gap-1">
										<form method="POST" action="?/toggleGuardrail" use:enhance={submitThenNotify}>
											<input type="hidden" name="guardrailId" value={guardrail.id} />
											<input type="hidden" name="enabled" value={String(!guardrail.enabled)} />
											<Button type="submit" size="sm" variant="outline">
												{guardrail.enabled ? 'Disable' : 'Enable'}
											</Button>
										</form>
										<Button
											size="icon-sm"
											variant="ghost"
											aria-label="Delete the {guardrail.name} guardrail"
											onclick={() => deleteGuardrail(guardrail)}
										>
											<TrashIcon />
										</Button>
									</div>
								{/if}
							</div>
							<ul class="flex flex-wrap gap-1.5">
								{#each guardrail.permissions as permission (permission)}
									<li>
										<Badge variant="danger" class="font-mono">{permission}</Badge>
									</li>
								{/each}
							</ul>
						</div>
					{/each}
				</div>
			{/if}

			{#snippet footer()}
				<span>
					A guardrail matches a permission and, optionally, a scope, principal selector and
					condition. It denies even the owner, so disable it rather than working around it.
				</span>
			{/snippet}
		</Panel>
	{:else if view === 'requests'}
		<Panel
			title="Access requests"
			icon={KeyRoundIcon}
			count={data.accessRequests.filter((request) => request.status === 'pending').length}
			description="Ask for a role at a scope for a few hours. An approver who is not the requester grants a binding that expires on its own."
			flush
		>
			{#snippet actions()}
				<Button size="sm" variant="outline" onclick={openRequest}
					><ClockIcon />Request access</Button
				>
			{/snippet}

			{#if data.accessRequests.length === 0}
				<div class="p-4">
					<EmptyState
						icon={KeyRoundIcon}
						compact
						title="No access requests"
						description="A request names a role, a scope, a reason and a duration of at most eight hours. It expires if nobody decides it within 24 hours."
					>
						<Button size="sm" variant="outline" onclick={openRequest}>Request access</Button>
					</EmptyState>
				</div>
			{:else}
				<Table.Root>
					<Table.Header class="bg-muted/45">
						<Table.Row>
							<Table.Head class="pl-4">Requester</Table.Head>
							<Table.Head>Role and scope</Table.Head>
							<Table.Head class="hidden lg:table-cell">Duration</Table.Head>
							<Table.Head class="hidden xl:table-cell">Reason</Table.Head>
							<Table.Head>Status</Table.Head>
							<Table.Head class="w-0 pr-4"><span class="sr-only">Actions</span></Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.accessRequests as accessRequest (accessRequest.id)}
							<Table.Row>
								<Table.Cell class="pl-4">
									<p class="text-sm font-medium">{memberName(accessRequest.requesterId)}</p>
									<p class="text-xs text-muted-foreground">
										{formatDateTime(accessRequest.createdAt)}
									</p>
								</Table.Cell>
								<Table.Cell>
									<span class="font-mono text-sm">{accessRequest.roleName}</span>
									<p class="mt-0.5 text-xs text-muted-foreground">
										{scopeLabel(accessRequest.scope)}
									</p>
								</Table.Cell>
								<Table.Cell class="hidden lg:table-cell">
									<p class="text-sm">{durationLabel(accessRequest.durationSeconds)}</p>
									{#if accessRequest.expiresAt !== null}
										<p class="mt-0.5 text-xs text-muted-foreground">
											{#if accessRequest.expiresAt <= data.now}
												<Badge variant="danger">Expired</Badge>
											{:else}
												Ends {timeUntil(accessRequest.expiresAt)}
											{/if}
										</p>
									{/if}
								</Table.Cell>
								<Table.Cell class="hidden max-w-64 xl:table-cell">
									<p class="truncate text-xs" title={accessRequest.reason}>
										{accessRequest.reason}
									</p>
									{#if accessRequest.changeRef}
										<p class="mt-0.5 truncate font-mono text-xs text-muted-foreground">
											{accessRequest.changeRef}
										</p>
									{/if}
								</Table.Cell>
								<Table.Cell>
									<Badge variant={requestStatusVariant(accessRequest.status)}>
										{accessRequest.status}
									</Badge>
								</Table.Cell>
								<Table.Cell class="pr-4">
									<div class="flex flex-wrap items-center justify-end gap-1">
										{#if accessRequest.canDecide}
											<form
												method="POST"
												action="?/approveAccessRequest"
												use:enhance={submitThenNotify}
											>
												<input type="hidden" name="requestId" value={accessRequest.id} />
												<Button type="submit" size="sm">
													<CircleCheckIcon />Approve
												</Button>
											</form>
											<form
												method="POST"
												action="?/denyAccessRequest"
												use:enhance={submitThenNotify}
											>
												<input type="hidden" name="requestId" value={accessRequest.id} />
												<Button type="submit" size="sm" variant="outline">
													<BanIcon />Deny
												</Button>
											</form>
										{/if}
										{#if accessRequest.canCancel}
											<form
												method="POST"
												action="?/cancelAccessRequest"
												use:enhance={submitThenNotify}
											>
												<input type="hidden" name="requestId" value={accessRequest.id} />
												<Button type="submit" size="sm" variant="ghost">
													<XIcon />Cancel
												</Button>
											</form>
										{/if}
									</div>
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			{/if}

			{#snippet footer()}
				<span>
					Approval creates a binding with an expiry. The requester can end it early; the audit log
					records the request, the decision and the binding id.
				</span>
			{/snippet}
		</Panel>

		<Panel
			title="Access reviews"
			icon={ClipboardCheckIcon}
			count={data.accessReviews.filter((review) => review.status === 'open').length}
			description="Recertify access on a schedule: snapshot the bindings at a scope, decide keep, revoke or shorten for each, then complete the campaign to apply it."
			flush
		>
			{#snippet actions()}
				{#if data.accessCan.review}
					<Button size="sm" onclick={openReview}><PlusIcon />Start review</Button>
				{/if}
			{/snippet}

			{#if data.accessReviews.length === 0}
				<div class="p-4">
					<EmptyState
						icon={ClipboardCheckIcon}
						compact
						title="No access reviews yet"
						description="A quarterly campaign snapshots every binding at a scope. Undecided items follow the campaign's default, so a review can always be completed."
					>
						{#if data.accessCan.review}
							<Button size="sm" onclick={openReview}><PlusIcon />Start a review</Button>
						{/if}
					</EmptyState>
				</div>
			{:else}
				<div class="divide-y">
					{#each data.accessReviews as review (review.id)}
						<div class="space-y-3 px-4 py-4">
							<div class="flex flex-wrap items-start justify-between gap-3">
								<div class="min-w-0 space-y-1">
									<p class="flex flex-wrap items-center gap-2">
										<span class="text-sm font-medium">{review.name}</span>
										<Badge variant={reviewStatusVariant(review.status)}>{review.status}</Badge>
										{#if review.overdue}
											<Badge
												variant="danger"
												title="Past its due date; the daily sweep will complete it">overdue</Badge
											>
										{/if}
										<Badge variant="secondary">{scopeLabel(review.scope)}</Badge>
										<Badge variant="outline">
											Default: {review.defaultDecision}
										</Badge>
										<Badge variant="secondary" class="tabular-nums">
											{review.items.length}
											{review.items.length === 1 ? 'binding' : 'bindings'}
										</Badge>
									</p>
									<p class="text-xs text-muted-foreground">
										Started {formatDateTime(review.createdAt)}
										{#if review.completedAt !== null}
											· Completed {formatDateTime(review.completedAt)}
										{/if}
										{#if review.assignedToMe > 0}
											· {review.assignedToMe} assigned to you
										{/if}
									</p>
								</div>
								{#if review.status === 'open' && review.canDecide}
									<form method="POST" action="?/completeReview" use:enhance={submitThenNotify}>
										<input type="hidden" name="reviewId" value={review.id} />
										<Button type="submit" size="sm">
											<CircleCheckIcon />Complete review
										</Button>
									</form>
								{/if}
							</div>

							{#if review.items.length === 0}
								<p class="text-xs text-muted-foreground">
									No live bindings at this scope when the review started.
								</p>
							{:else}
								<Table.Root>
									<Table.Header>
										<Table.Row>
											<Table.Head>Principal</Table.Head>
											<Table.Head>Role</Table.Head>
											<Table.Head class="hidden lg:table-cell">Scope</Table.Head>
											<Table.Head class="hidden md:table-cell">Last used</Table.Head>
											<Table.Head>Decision</Table.Head>
											{#if review.status === 'open' && review.canDecide}
												<Table.Head class="w-0 text-right">Set</Table.Head>
											{/if}
										</Table.Row>
									</Table.Header>
									<Table.Body>
										{#each review.items as item (item.id)}
											<Table.Row>
												<Table.Cell>
													<p class="text-sm font-medium">
														{principalName({
															principalType: item.principalType as PrincipalType,
															principalId: item.principalId
														})}
													</p>
													<p class="mt-0.5 truncate font-mono text-xs text-muted-foreground">
														{item.principalType} · {item.principalId}
													</p>
												</Table.Cell>
												<Table.Cell>
													<span class="font-mono text-sm">{roleName(item.roleId)}</span>
												</Table.Cell>
												<Table.Cell class="hidden lg:table-cell">
													<p class="text-sm">{scopeLabel(item.scope)}</p>
												</Table.Cell>
												<Table.Cell class="hidden md:table-cell">
													<p class="text-xs text-muted-foreground">{usageLabel(item)}</p>
												</Table.Cell>
												<Table.Cell>
													<Badge variant={decisionVariant(item.decision)}>
														{item.decision ?? 'undecided'}
													</Badge>
												</Table.Cell>
												{#if review.status === 'open' && review.canDecide}
													<Table.Cell class="text-right">
														<form
															method="POST"
															action="?/decideReviewItem"
															class="flex flex-wrap justify-end gap-1"
															use:enhance={submitThenNotify}
														>
															<input type="hidden" name="itemId" value={item.id} />
															<Button
																type="submit"
																name="decision"
																value="keep"
																size="sm"
																variant="outline"
															>
																Keep
															</Button>
															<Button
																type="submit"
																name="decision"
																value="shorten"
																size="sm"
																variant="outline"
															>
																Shorten
															</Button>
															<Button
																type="submit"
																name="decision"
																value="revoke"
																size="sm"
																variant="destructive"
															>
																Revoke
															</Button>
														</form>
													</Table.Cell>
												{/if}
											</Table.Row>
										{/each}
									</Table.Body>
								</Table.Root>
							{/if}
						</div>
					{/each}
				</div>
			{/if}

			{#snippet footer()}
				<span>
					“Shorten” caps a binding at 30 days. Completing applies every decision at once; an
					undecided item takes the campaign default. A binding removed since the snapshot is
					skipped.
				</span>
			{/snippet}
		</Panel>

		<Panel
			title="Why can't I do something?"
			icon={CircleQuestionMarkIcon}
			description="Ask the authorization engine what it decides for you, and which bindings it considered."
		>
			<form
				class="space-y-4"
				onsubmit={(event) => {
					event.preventDefault();
					void explain();
				}}
			>
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field>
						<Field.Label for="explain-permission">Permission</Field.Label>
						<NativeSelect.Root
							id="explain-permission"
							name="permission"
							required
							bind:value={explainPermission}
							class="w-full"
						>
							<NativeSelect.Option value="">Pick a permission</NativeSelect.Option>
							{#each data.catalog as group (group.resource)}
								<NativeSelect.OptGroup label={group.label}>
									{#each group.permissions as entry (entry.permission)}
										<NativeSelect.Option value={entry.permission}>
											{entry.permission}
										</NativeSelect.Option>
									{/each}
								</NativeSelect.OptGroup>
							{/each}
						</NativeSelect.Root>
					</Field.Field>

					<Field.Field>
						<Field.Label for="explain-resource">Resource</Field.Label>
						<NativeSelect.Root
							id="explain-resource"
							name="resourceType"
							value={explainResourceType}
							onchange={(event) => {
								explainResourceType = event.currentTarget.value as ScopeType;
								explainResult = null;
							}}
							class="w-full"
						>
							<NativeSelect.Option value="org">The whole organisation</NativeSelect.Option>
							<NativeSelect.Option value="project">A project</NativeSelect.Option>
							<NativeSelect.Option value="environment">An environment</NativeSelect.Option>
						</NativeSelect.Root>
					</Field.Field>
				</div>

				{#if explainResourceType !== 'org'}
					<div class="grid gap-4 sm:grid-cols-2">
						<Field.Field>
							<Field.Label for="explain-project">Project</Field.Label>
							<NativeSelect.Root
								id="explain-project"
								name="projectId"
								required
								bind:value={explainProject}
								onchange={() => (explainEnvironment = '')}
								class="w-full"
							>
								<NativeSelect.Option value="">Pick a project</NativeSelect.Option>
								{#each data.projects as project (project.id)}
									<NativeSelect.Option value={project.id}>{project.name}</NativeSelect.Option>
								{/each}
							</NativeSelect.Root>
						</Field.Field>
						{#if explainResourceType === 'environment'}
							<Field.Field>
								<Field.Label for="explain-environment">Environment</Field.Label>
								<NativeSelect.Root
									id="explain-environment"
									name="environmentId"
									required
									bind:value={explainEnvironment}
									class="w-full"
								>
									<NativeSelect.Option value="">Pick an environment</NativeSelect.Option>
									{#each projectById.get(explainProject)?.environments ?? [] as environment (environment.id)}
										<NativeSelect.Option value={environment.id}>
											{environment.name}
										</NativeSelect.Option>
									{/each}
								</NativeSelect.Root>
							</Field.Field>
						{/if}
					</div>
				{/if}

				<div class="flex flex-wrap items-center gap-3">
					<Button type="submit" variant="outline" disabled={explainLoading}>
						<CircleQuestionMarkIcon />{explainLoading ? 'Checking…' : 'Check access'}
					</Button>
					{#if explainError}
						<p class="text-sm text-destructive">{explainError}</p>
					{/if}
				</div>
			</form>

			{#if explainResult}
				<div class="mt-5 space-y-3 rounded-lg border bg-muted/20 p-4">
					<div class="flex flex-wrap items-center gap-2">
						<Badge variant={explainResult.allow ? 'success' : 'danger'}>
							{explainResult.allow ? 'Allowed' : 'Denied'}
						</Badge>
						<span class="text-sm font-medium">
							{REASONS[explainResult.reason] ?? explainResult.reason}
						</span>
					</div>
					<p class="text-xs text-muted-foreground">
						Decided by <span class="font-medium text-foreground">{viaLabel(explainResult.via)}</span
						>.
					</p>

					{#if explainResult.chain.length > 0}
						<Table.Root>
							<Table.Header>
								<Table.Row>
									<Table.Head>Binding</Table.Head>
									<Table.Head>Scope</Table.Head>
									<Table.Head class="w-0">Outcome</Table.Head>
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{#each explainResult.chain as entry (entry.bindingId + entry.outcome)}
									<Table.Row>
										<Table.Cell>
											<span class="font-mono text-xs">{roleName(entry.roleId)}</span>
											<p class="mt-0.5 font-mono text-xs text-muted-foreground">
												{entry.bindingId}
											</p>
										</Table.Cell>
										<Table.Cell class="text-xs">{scopeLabel(entry.scope)}</Table.Cell>
										<Table.Cell>
											<Badge variant={outcomeVariant(entry.outcome)}>{entry.outcome}</Badge>
										</Table.Cell>
									</Table.Row>
								{/each}
							</Table.Body>
						</Table.Root>
					{:else}
						<p class="text-xs text-muted-foreground">
							No grant mentions this permission for your principal.
						</p>
					{/if}
				</div>
			{/if}
		</Panel>
	{:else}
		{#if data.accessCan.serviceAccounts || data.serviceAccounts.length > 0}
			<Panel
				title="Service accounts"
				icon={KeyRoundIcon}
				count={data.serviceAccounts.length}
				description="Org-owned machine principals. An account unused for 90 days is flagged; disabling it keeps its keys and bindings."
				flush
			>
				{#snippet actions()}
					{#if data.accessCan.manageKeys && data.serviceAccounts.length > 0}
						<Button size="sm" variant="outline" onclick={() => openKey('')}>
							<PlusIcon />New key
						</Button>
					{/if}
				{/snippet}
				{#if data.serviceAccounts.length === 0}
					<div class="p-4">
						<EmptyState
							icon={KeyRoundIcon}
							compact
							title="No service accounts"
							description="Create one from the API or CLI, then bind its sa_… id like any other principal."
						/>
					</div>
				{:else}
					<Table.Root>
						<Table.Header class="bg-muted/45">
							<Table.Row>
								<Table.Head class="pl-4">Account</Table.Head>
								<Table.Head>Owner</Table.Head>
								<Table.Head>Last used</Table.Head>
								<Table.Head>Status</Table.Head>
								<Table.Head class="pr-4">Actions</Table.Head>
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{#each data.serviceAccounts as account (account.id)}
								<Table.Row>
									<Table.Cell class="pl-4">
										<p class="text-sm font-medium">{account.name}</p>
										<p class="mt-0.5 truncate font-mono text-xs text-muted-foreground">
											{account.id}
										</p>
									</Table.Cell>
									<Table.Cell class="text-sm">
										{account.ownerGroupId
											? (data.groups.find((group) => group.id === account.ownerGroupId)?.name ??
												account.ownerGroupId)
											: 'Organisation'}
									</Table.Cell>
									<Table.Cell class="text-sm text-muted-foreground">
										{usageLabel(account)}
									</Table.Cell>
									<Table.Cell>
										<div class="flex flex-wrap items-center gap-1.5">
											{#if account.disabled}
												<Badge variant="neutral">disabled</Badge>
											{:else if account.unused}
												<Badge variant="warning">Unused for {account.unusedDays} days</Badge>
											{:else}
												<Badge variant="success">in use</Badge>
											{/if}
										</div>
									</Table.Cell>
									<Table.Cell class="pr-4">
										<div class="flex flex-wrap items-center gap-1.5">
											{#if data.accessCan.impersonate}
												<Button
													size="sm"
													variant="outline"
													disabled={account.disabled}
													onclick={() => openToken(account.id)}
												>
													Issue token
												</Button>
											{/if}
											{#if data.accessCan.manageKeys}
												<Button
													size="sm"
													variant="ghost"
													onclick={() => openKey(account.id)}
													aria-label="New key for {account.name}"
												>
													<PlusIcon />Key
												</Button>
											{/if}
										</div>
									</Table.Cell>
								</Table.Row>
							{/each}
						</Table.Body>
					</Table.Root>
				{/if}

				{#if serviceAccountKeyRows.length > 0}
					<div class="border-t">
						<div class="flex items-center justify-between px-4 py-3">
							<p class="text-sm font-medium">Keys</p>
							<p class="text-xs text-muted-foreground">The secret is shown once, at creation.</p>
						</div>
						<Table.Root>
							<Table.Header class="bg-muted/45">
								<Table.Row>
									<Table.Head class="pl-4">Key</Table.Head>
									<Table.Head>Account</Table.Head>
									<Table.Head>Expires</Table.Head>
									<Table.Head>Last used</Table.Head>
									<Table.Head>State</Table.Head>
									<Table.Head class="pr-4">Actions</Table.Head>
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{#each serviceAccountKeyRows as key (key.id)}
									<Table.Row>
										<Table.Cell class="pl-4">
											<p class="text-sm font-medium">{key.name}</p>
											<p class="font-mono text-xs text-muted-foreground">{key.start}…</p>
										</Table.Cell>
										<Table.Cell class="text-sm">{key.accountName}</Table.Cell>
										<Table.Cell class="text-sm text-muted-foreground">
											{key.expiresAt === null ? 'never' : formatDateTime(key.expiresAt)}
										</Table.Cell>
										<Table.Cell class="text-sm text-muted-foreground">
											{key.lastUsedAt === null ? 'never' : formatDateTime(key.lastUsedAt)}
										</Table.Cell>
										<Table.Cell>
											{#if key.revokedAt !== null}
												<Badge variant="neutral">revoked</Badge>
											{:else}
												<Badge variant="success">active</Badge>
											{/if}
										</Table.Cell>
										<Table.Cell class="pr-4">
											{#if key.revokedAt === null && data.accessCan.manageKeys}
												<Button
													size="sm"
													variant="ghost"
													onclick={() => revokeServiceAccountKey(key)}
												>
													<TrashIcon />Revoke
												</Button>
											{/if}
										</Table.Cell>
									</Table.Row>
								{/each}
							</Table.Body>
						</Table.Root>
					</div>
				{/if}
			</Panel>
		{/if}

		{#if data.accessCan.federation || data.federationTrusts.length > 0}
			<Panel
				title="Federation trusts"
				icon={NetworkIcon}
				count={data.federationTrusts.length}
				description="Keyless CI: an OIDC issuer, audience and subject pattern mint a short-lived token for one service account. The exchange enforces the trust's TTL cap and restriction."
				flush
			>
				{#snippet actions()}
					{#if data.accessCan.manageFederation && data.serviceAccounts.length > 0}
						<Button size="sm" onclick={() => (federationOpen = true)}>
							<PlusIcon />Add trust
						</Button>
					{/if}
				{/snippet}
				{#if data.federationTrusts.length === 0}
					<div class="p-4">
						<EmptyState
							icon={NetworkIcon}
							compact
							title="No federation trusts"
							description="Add one for GitHub Actions, GitLab, Kubernetes or another Yoal platform. It maps the issuer's tokens to a service account."
						/>
					</div>
				{:else}
					<Table.Root>
						<Table.Header class="bg-muted/45">
							<Table.Row>
								<Table.Head class="pl-4">Issuer</Table.Head>
								<Table.Head>Audience</Table.Head>
								<Table.Head>Subject</Table.Head>
								<Table.Head>Service account</Table.Head>
								<Table.Head>Max TTL</Table.Head>
								<Table.Head class="pr-4">Actions</Table.Head>
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{#each data.federationTrusts as trust (trust.id)}
								<Table.Row>
									<Table.Cell class="pl-4">
										<p class="max-w-72 truncate font-mono text-xs" title={trust.issuer}>
											{trust.issuer}
										</p>
										<p class="font-mono text-[11px] text-muted-foreground">{trust.id}</p>
									</Table.Cell>
									<Table.Cell>
										<div class="flex max-w-48 flex-wrap gap-1">
											{#each trust.audiences as audience (audience)}
												<Badge variant="secondary" class="font-mono font-normal">{audience}</Badge>
											{/each}
										</div>
									</Table.Cell>
									<Table.Cell class="font-mono text-xs">{trust.subjectPattern}</Table.Cell>
									<Table.Cell class="text-sm">
										{serviceAccountById.get(trust.serviceAccountId)?.name ?? trust.serviceAccountId}
									</Table.Cell>
									<Table.Cell class="text-sm text-muted-foreground">
										{trust.maxTtlSeconds}s
									</Table.Cell>
									<Table.Cell class="pr-4">
										{#if data.accessCan.manageFederation}
											<Button
												size="sm"
												variant="ghost"
												onclick={() => deleteFederationTrust(trust)}
											>
												<TrashIcon />Delete
											</Button>
										{/if}
									</Table.Cell>
								</Table.Row>
							{/each}
						</Table.Body>
					</Table.Root>
				{/if}
			</Panel>
		{/if}

		{#if !data.accessCan.serviceAccounts && data.serviceAccounts.length === 0 && !data.accessCan.federation && data.federationTrusts.length === 0}
			<EmptyState
				icon={KeyRoundIcon}
				title="Nothing to show here"
				description="Your role cannot see this organisation’s service accounts. An owner can give you access under Roles."
			/>
		{/if}
	{/if}
</div>

{#if data.accessCan.manageRoles}
	<FormDialog
		bind:open={createRoleOpen}
		icon={ShieldCheckIcon}
		title="Create a role"
		description="Pick the permissions this role grants. A role applies wherever it is bound: organisation, project or environment."
		action="?/createRole"
		submitLabel="Create role"
		size="lg"
	>
		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="role-name">Name</Field.Label>
				<Input
					id="role-name"
					name="name"
					placeholder="release-manager"
					required
					minlength={2}
					maxlength={40}
					autocapitalize="off"
					spellcheck="false"
					class="font-mono text-sm"
				/>
				<Field.Description>Lowercase letters, digits and single hyphens.</Field.Description>
			</Field.Field>
			<Field.Field>
				<Field.Label for="role-description">
					Description <span class="font-normal text-muted-foreground">optional</span>
				</Field.Label>
				<Input id="role-description" name="description" maxlength={200} />
			</Field.Field>
		</div>

		<Field.Set>
			<Field.Legend variant="label">Permissions</Field.Legend>
			<Field.Description>The role needs at least one.</Field.Description>
			<div class="max-h-80 space-y-4 overflow-y-auto rounded-lg border p-3">
				{#each data.catalog as group (group.resource)}
					<fieldset class="space-y-2">
						<legend class="text-xs font-medium text-muted-foreground">{group.label}</legend>
						<div class="grid gap-1.5 sm:grid-cols-2">
							{#each group.permissions as entry (entry.permission)}
								<Field.Field orientation="horizontal" class="gap-2">
									<Checkbox
										id="permission-{entry.permission.replaceAll(':', '-')}"
										name="permissions"
										value={entry.permission}
									/>
									<Field.Label
										for="permission-{entry.permission.replaceAll(':', '-')}"
										class="font-mono text-xs font-normal"
									>
										{entry.permission}
									</Field.Label>
									<Badge variant={riskVariant(entry.risk)}>{entry.risk}</Badge>
								</Field.Field>
							{/each}
						</div>
					</fieldset>
				{/each}
			</div>
		</Field.Set>
	</FormDialog>
{/if}

{#if data.accessCan.manageBindings}
	<FormDialog
		bind:open={bindingOpen}
		icon={UserRoundIcon}
		title="Add a binding"
		description="Grant a role to a person, group or service account. A project binding for someone with no organisation binding makes them a guest."
		action="?/createBinding"
		submitLabel="Add binding"
		size="lg"
	>
		<Field.Group>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="binding-principal-type">Binding for</Field.Label>
					<NativeSelect.Root
						id="binding-principal-type"
						name="principalType"
						value={bindingPrincipalType}
						onchange={(event) => {
							bindingPrincipalType = event.currentTarget.value as PrincipalType;
						}}
						class="w-full"
					>
						<NativeSelect.Option value="user">A person</NativeSelect.Option>
						<NativeSelect.Option value="group">A group</NativeSelect.Option>
						<NativeSelect.Option value="serviceAccount">A service account</NativeSelect.Option>
					</NativeSelect.Root>
				</Field.Field>

				<Field.Field>
					{#if bindingPrincipalType === 'user'}
						<Field.Label for="binding-principal">Member</Field.Label>
						<NativeSelect.Root id="binding-principal" name="principalId" required class="w-full">
							<NativeSelect.Option value="">Pick a member</NativeSelect.Option>
							{#each data.members as member (member.userId)}
								<NativeSelect.Option value={member.userId}>
									{member.email ? `${member.name} (${member.email})` : member.name}
								</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
					{:else if bindingPrincipalType === 'group'}
						<Field.Label for="binding-principal">Group</Field.Label>
						<NativeSelect.Root id="binding-principal" name="principalId" required class="w-full">
							<NativeSelect.Option value="">Pick a group</NativeSelect.Option>
							{#each data.groups as group (group.id)}
								<NativeSelect.Option value={group.id}>{group.name}</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
					{:else}
						<Field.Label for="binding-principal">Service account id</Field.Label>
						<Input
							id="binding-principal"
							name="principalId"
							required
							placeholder="sa_…"
							autocapitalize="off"
							spellcheck="false"
							class="font-mono text-sm"
						/>
						<Field.Description>
							Service accounts get their own id on their Access page.
						</Field.Description>
					{/if}
				</Field.Field>
			</div>

			<Field.Field>
				<Field.Label for="binding-role">Role</Field.Label>
				<NativeSelect.Root id="binding-role" name="roleId" required class="w-full">
					<NativeSelect.Option value="">Pick a role</NativeSelect.Option>
					{#each data.roles as role (role.id)}
						<NativeSelect.Option value={role.id}>
							{role.name}{role.builtIn ? ' (built-in)' : ' (custom)'}
						</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="binding-scope">Scope</Field.Label>
					<NativeSelect.Root
						id="binding-scope"
						name="scopeType"
						value={bindingScopeType}
						onchange={(event) => {
							bindingScopeType = event.currentTarget.value as ScopeType;
							bindingProject = '';
							bindingEnvironment = '';
						}}
						class="w-full"
					>
						<NativeSelect.Option value="org">The whole organisation</NativeSelect.Option>
						<NativeSelect.Option value="project">One project</NativeSelect.Option>
						<NativeSelect.Option value="environment">One environment</NativeSelect.Option>
					</NativeSelect.Root>
				</Field.Field>

				{#if bindingScopeType !== 'org'}
					<Field.Field>
						<Field.Label for="binding-project">Project</Field.Label>
						<NativeSelect.Root
							id="binding-project"
							name="projectId"
							required
							bind:value={bindingProject}
							onchange={() => (bindingEnvironment = '')}
							class="w-full"
						>
							<NativeSelect.Option value="">Pick a project</NativeSelect.Option>
							{#each data.projects as project (project.id)}
								<NativeSelect.Option value={project.id}>{project.name}</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
					</Field.Field>
				{/if}
			</div>

			{#if bindingScopeType === 'environment'}
				<Field.Field>
					<Field.Label for="binding-environment">Environment</Field.Label>
					<NativeSelect.Root
						id="binding-environment"
						name="environmentId"
						required
						bind:value={bindingEnvironment}
						class="w-full"
					>
						<NativeSelect.Option value="">Pick an environment</NativeSelect.Option>
						{#each projectById.get(bindingProject)?.environments ?? [] as environment (environment.id)}
							<NativeSelect.Option value={environment.id}>{environment.name}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
				</Field.Field>
			{/if}

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="binding-expiry">
						Expires <span class="font-normal text-muted-foreground">optional</span>
					</Field.Label>
					<Input id="binding-expiry" name="expiresAt" type="datetime-local" />
					<Field.Description>Leave blank for a standing grant.</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="binding-reason">
						Reason <span class="font-normal text-muted-foreground">optional</span>
					</Field.Label>
					<Input id="binding-reason" name="reason" maxlength={500} />
					<Field.Description>Shown in the binding list and the audit log.</Field.Description>
				</Field.Field>
			</div>
		</Field.Group>
	</FormDialog>
{/if}

{#if data.accessCan.manageGroups}
	<FormDialog
		bind:open={createGroupOpen}
		icon={UsersIcon}
		title="Create a group"
		description="Add members after creating it, then bind a role to the group."
		action="?/createGroup"
		submitLabel="Create group"
	>
		<Field.Group>
			<Field.Field>
				<Field.Label for="group-name">Name</Field.Label>
				<Input
					id="group-name"
					name="name"
					placeholder="engineering"
					required
					minlength={2}
					maxlength={40}
					autocapitalize="off"
					spellcheck="false"
					class="font-mono text-sm"
				/>
				<Field.Description>Letters, digits and single hyphens.</Field.Description>
			</Field.Field>
			<Field.Field>
				<Field.Label for="group-description">
					Description <span class="font-normal text-muted-foreground">optional</span>
				</Field.Label>
				<Textarea id="group-description" name="description" rows={2} maxlength={200} />
			</Field.Field>
		</Field.Group>
	</FormDialog>
{/if}

{#if data.accessCan.manageGuardrails}
	<FormDialog
		bind:open={guardrailOpen}
		icon={LockIcon}
		title="Create a guardrail"
		description="Start from one of the IAM.md §9.2 templates. A guardrail denies, and a deny beats every allow."
		action="?/createGuardrail"
		submitLabel="Create guardrail"
		size="lg"
	>
		<Field.Group>
			<Field.Field>
				<Field.Label for="guardrail-template">Template</Field.Label>
				<NativeSelect.Root id="guardrail-template" name="template" required class="w-full">
					<NativeSelect.Option value="">Pick a template</NativeSelect.Option>
					{#each data.guardrailTemplates as template (template.key)}
						<NativeSelect.Option value={template.key} disabled={!template.available}>
							{template.name}{template.available ? '' : ' (not available yet)'}
						</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
				<Field.Description>
					“Office only” is listed but cannot be created: it needs a negated IP condition, which the
					engine does not support yet. MCP selectors are stored as written; the engine currently
					selects by binding type, so “No destructive MCP” takes effect once it selects by principal
					kind.
				</Field.Description>
			</Field.Field>

			<Field.Field>
				<Field.Label for="guardrail-name">
					Name <span class="font-normal text-muted-foreground">optional</span>
				</Field.Label>
				<Input id="guardrail-name" name="name" maxlength={80} placeholder="Use the template name" />
				<Field.Description>Shown in the list and the audit log.</Field.Description>
			</Field.Field>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="guardrail-scope">Scope</Field.Label>
					<NativeSelect.Root
						id="guardrail-scope"
						name="scopeType"
						value={guardrailScopeType}
						onchange={(event) => {
							guardrailScopeType = event.currentTarget.value as 'org' | 'project';
							guardrailScopeProject = '';
						}}
						class="w-full"
					>
						<NativeSelect.Option value="org">The whole organisation</NativeSelect.Option>
						<NativeSelect.Option value="project">One project</NativeSelect.Option>
					</NativeSelect.Root>
				</Field.Field>

				{#if guardrailScopeType === 'project'}
					<Field.Field>
						<Field.Label for="guardrail-project">Project</Field.Label>
						<NativeSelect.Root
							id="guardrail-project"
							name="projectId"
							required
							bind:value={guardrailScopeProject}
							class="w-full"
						>
							<NativeSelect.Option value="">Pick a project</NativeSelect.Option>
							{#each data.projects as project (project.id)}
								<NativeSelect.Option value={project.id}>{project.name}</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
					</Field.Field>
				{/if}
			</div>
		</Field.Group>
	</FormDialog>
{/if}

{#if data.accessCan.review}
	<FormDialog
		bind:open={reviewOpen}
		icon={ClipboardCheckIcon}
		title="Start an access review"
		description="Snapshot every live binding at a scope and recertify it. Items are assigned to the scope's managers as a hint; deciding one needs the review permission."
		action="?/startReview"
		submitLabel="Start review"
		size="lg"
	>
		<Field.Group>
			<Field.Field>
				<Field.Label for="review-name">
					Name <span class="font-normal text-muted-foreground">optional</span>
				</Field.Label>
				<Input id="review-name" name="name" maxlength={80} placeholder="Q4 access review" />
			</Field.Field>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="review-scope">Scope</Field.Label>
					<NativeSelect.Root
						id="review-scope"
						name="scopeType"
						value={reviewScopeType}
						onchange={(event) => {
							reviewScopeType = event.currentTarget.value as ScopeType;
							reviewScopeProject = '';
							reviewScopeEnvironment = '';
						}}
						class="w-full"
					>
						<NativeSelect.Option value="org">The whole organisation</NativeSelect.Option>
						<NativeSelect.Option value="project">One project</NativeSelect.Option>
						<NativeSelect.Option value="environment">One environment</NativeSelect.Option>
					</NativeSelect.Root>
					<Field.Description>
						An organisation review covers every binding. A project review covers the project, its
						environments and its resources.
					</Field.Description>
				</Field.Field>

				<Field.Field>
					<Field.Label for="review-default">Undecided items</Field.Label>
					<NativeSelect.Root id="review-default" name="defaultDecision" value="keep" class="w-full">
						<NativeSelect.Option value="keep">Keep access</NativeSelect.Option>
						<NativeSelect.Option value="revoke">Revoke access</NativeSelect.Option>
					</NativeSelect.Root>
					<Field.Description>Applied to anything left undecided at completion.</Field.Description>
				</Field.Field>
			</div>

			{#if reviewScopeType !== 'org'}
				<Field.Field>
					<Field.Label for="review-project">Project</Field.Label>
					<NativeSelect.Root
						id="review-project"
						name="projectId"
						required
						bind:value={reviewScopeProject}
						onchange={() => (reviewScopeEnvironment = '')}
						class="w-full"
					>
						<NativeSelect.Option value="">Pick a project</NativeSelect.Option>
						{#each data.projects as project (project.id)}
							<NativeSelect.Option value={project.id}>{project.name}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
				</Field.Field>
			{/if}
		</Field.Group>

		{#if reviewScopeType === 'environment'}
			<Field.Field>
				<Field.Label for="review-environment">Environment</Field.Label>
				<NativeSelect.Root
					id="review-environment"
					name="environmentId"
					required
					bind:value={reviewScopeEnvironment}
					class="w-full"
				>
					<NativeSelect.Option value="">Pick an environment</NativeSelect.Option>
					{#each projectById.get(reviewScopeProject)?.environments ?? [] as environment (environment.id)}
						<NativeSelect.Option value={environment.id}>{environment.name}</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>
		{/if}
	</FormDialog>
{/if}

<FormDialog
	bind:open={requestOpen}
	icon={KeyRoundIcon}
	title="Request access"
	description="Ask for a role at a scope for a few hours. Someone else with the authority to grant it must approve, and the binding expires on its own."
	action="?/requestAccess"
	submitLabel="Request access"
	size="lg"
>
	<Field.Group>
		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="request-role">Role</Field.Label>
				<NativeSelect.Root id="request-role" name="roleId" required class="w-full">
					<NativeSelect.Option value="">Pick a role</NativeSelect.Option>
					{#each data.roles as role (role.id)}
						<NativeSelect.Option value={role.id}>
							{role.name}{role.builtIn ? ' (built-in)' : ' (custom)'}
						</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>

			<Field.Field>
				<Field.Label for="request-duration">Duration</Field.Label>
				<NativeSelect.Root id="request-duration" name="durationSeconds" value="3600" class="w-full">
					<NativeSelect.Option value="1800">30 minutes</NativeSelect.Option>
					<NativeSelect.Option value="3600">1 hour</NativeSelect.Option>
					<NativeSelect.Option value="7200">2 hours</NativeSelect.Option>
					<NativeSelect.Option value="14400">4 hours</NativeSelect.Option>
					<NativeSelect.Option value="28800">8 hours</NativeSelect.Option>
				</NativeSelect.Root>
				<Field.Description>The maximum is eight hours.</Field.Description>
			</Field.Field>
		</div>

		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="request-scope">Scope</Field.Label>
				<NativeSelect.Root
					id="request-scope"
					name="scopeType"
					value={requestScopeType}
					onchange={(event) => {
						requestScopeType = event.currentTarget.value as ScopeType;
						requestScopeProject = '';
						requestScopeEnvironment = '';
					}}
					class="w-full"
				>
					<NativeSelect.Option value="org">The whole organisation</NativeSelect.Option>
					<NativeSelect.Option value="project">One project</NativeSelect.Option>
					<NativeSelect.Option value="environment">One environment</NativeSelect.Option>
				</NativeSelect.Root>
			</Field.Field>

			{#if requestScopeType !== 'org'}
				<Field.Field>
					<Field.Label for="request-project">Project</Field.Label>
					<NativeSelect.Root
						id="request-project"
						name="projectId"
						required
						bind:value={requestScopeProject}
						onchange={() => (requestScopeEnvironment = '')}
						class="w-full"
					>
						<NativeSelect.Option value="">Pick a project</NativeSelect.Option>
						{#each data.projects as project (project.id)}
							<NativeSelect.Option value={project.id}>{project.name}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
				</Field.Field>
			{/if}
		</div>

		{#if requestScopeType === 'environment'}
			<Field.Field>
				<Field.Label for="request-environment">Environment</Field.Label>
				<NativeSelect.Root
					id="request-environment"
					name="environmentId"
					required
					bind:value={requestScopeEnvironment}
					class="w-full"
				>
					<NativeSelect.Option value="">Pick an environment</NativeSelect.Option>
					{#each projectById.get(requestScopeProject)?.environments ?? [] as environment (environment.id)}
						<NativeSelect.Option value={environment.id}>{environment.name}</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>
		{/if}

		<Field.Field>
			<Field.Label for="request-reason">Reason</Field.Label>
			<Textarea
				id="request-reason"
				name="reason"
				rows={3}
				required
				minlength={3}
				maxlength={500}
				placeholder="What will you do, and why now?"
			/>
			<Field.Description>Shown to the approver and kept in the audit log.</Field.Description>
		</Field.Field>

		<Field.Field>
			<Field.Label for="request-change-ref">
				Change reference <span class="font-normal text-muted-foreground">optional</span>
			</Field.Label>
			<Input
				id="request-change-ref"
				name="changeRef"
				maxlength={200}
				placeholder="A ticket, deploy or incident id"
			/>
		</Field.Field>
	</Field.Group>
</FormDialog>

{#if data.accessCan.manageFederation && data.serviceAccounts.length > 0}
	<FormDialog
		bind:open={federationOpen}
		icon={NetworkIcon}
		title="Add a federation trust"
		description="Map an OIDC issuer to one service account. A token whose issuer, audience and subject match is exchanged for a short-lived Yoal token for that account."
		action="?/createFederationTrust"
		submitLabel="Add trust"
		size="lg"
	>
		<Field.Group>
			<Field.Field>
				<Field.Label for="trust-service-account">Service account</Field.Label>
				<NativeSelect.Root
					id="trust-service-account"
					name="serviceAccountId"
					required
					class="w-full"
				>
					<NativeSelect.Option value="">Pick a service account</NativeSelect.Option>
					{#each data.serviceAccounts as account (account.id)}
						<NativeSelect.Option value={account.id} disabled={account.disabled}>
							{account.name}{account.disabled ? ' (disabled)' : ''}
						</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
				<Field.Description>
					The account whose bindings the exchanged token carries. Bind it first.
				</Field.Description>
			</Field.Field>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="trust-issuer">Issuer</Field.Label>
					<Input
						id="trust-issuer"
						name="issuer"
						required
						maxlength={2048}
						placeholder="https://token.actions.githubusercontent.com"
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
					<Field.Description>The exact <code>iss</code> claim; no trailing slash.</Field.Description
					>
				</Field.Field>
				<Field.Field>
					<Field.Label for="trust-audiences">Audiences</Field.Label>
					<Input
						id="trust-audiences"
						name="audiences"
						required
						placeholder="https://control.example.com"
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
					<Field.Description>
						Comma or space separated. A subject token must carry one of them.
					</Field.Description>
				</Field.Field>
			</div>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="trust-subject">Subject pattern</Field.Label>
					<Input
						id="trust-subject"
						name="subjectPattern"
						maxlength={512}
						placeholder="repo:acme/web:ref:refs/heads/main"
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
					<Field.Description>
						Glob: <code>*</code> within a segment, <code>**</code> across. Empty means any subject.
					</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="trust-ttl">Maximum TTL</Field.Label>
					<NativeSelect.Root id="trust-ttl" name="maxTtlSeconds" value="900" class="w-full">
						<NativeSelect.Option value="900">15 minutes</NativeSelect.Option>
						<NativeSelect.Option value="1800">30 minutes</NativeSelect.Option>
						<NativeSelect.Option value="3600">1 hour</NativeSelect.Option>
					</NativeSelect.Root>
					<Field.Description>The exchange never mints longer than one hour.</Field.Description>
				</Field.Field>
			</div>

			<Field.Field>
				<Field.Label for="trust-conditions">
					Claim conditions <span class="font-normal text-muted-foreground">optional</span>
				</Field.Label>
				<Textarea
					id="trust-conditions"
					name="claimConditions"
					rows={2}
					placeholder={'{"ref":"refs/heads/main"}'}
					class="font-mono text-sm"
				/>
				<Field.Description
					>A JSON object; every claim named must equal the token's value.</Field.Description
				>
			</Field.Field>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="trust-permissions">
						Permission ceiling <span class="font-normal text-muted-foreground">optional</span>
					</Field.Label>
					<Input
						id="trust-permissions"
						name="permissions"
						placeholder="project:read, deployment:create"
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
					<Field.Description>
						Comma separated. Empty means the account's bindings are the ceiling.
					</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="trust-resources">
						Resource limits <span class="font-normal text-muted-foreground">optional</span>
					</Field.Label>
					<Input
						id="trust-resources"
						name="resources"
						placeholder="project:web, database:*"
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
					<Field.Description>Comma separated; only ever narrows the token.</Field.Description>
				</Field.Field>
			</div>
		</Field.Group>
	</FormDialog>
{/if}

{#if data.accessCan.impersonate}
	<FormDialog
		bind:open={tokenOpen}
		icon={KeyRoundIcon}
		title="Issue a service account token"
		description="A short-lived STS token for debugging or a one-off run. It carries the account's bindings, and the swap is audited against you."
		action="?/issueServiceAccountToken"
		submitLabel="Issue token"
	>
		<Field.Group>
			<Field.Field>
				<Field.Label for="token-account">Service account</Field.Label>
				<NativeSelect.Root
					id="token-account"
					name="serviceAccountId"
					required
					bind:value={tokenAccount}
					class="w-full"
				>
					<NativeSelect.Option value="">Pick a service account</NativeSelect.Option>
					{#each data.serviceAccounts as account (account.id)}
						<NativeSelect.Option value={account.id} disabled={account.disabled}>
							{account.name}{account.disabled ? ' (disabled)' : ''}
						</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>
			<Field.Field>
				<Field.Label for="token-ttl">Lifetime</Field.Label>
				<NativeSelect.Root id="token-ttl" name="ttl" bind:value={tokenTtl} class="w-full">
					<NativeSelect.Option value="900">15 minutes</NativeSelect.Option>
					<NativeSelect.Option value="1800">30 minutes</NativeSelect.Option>
					<NativeSelect.Option value="3600">1 hour</NativeSelect.Option>
				</NativeSelect.Root>
				<Field.Description>The maximum is one hour.</Field.Description>
			</Field.Field>
		</Field.Group>
	</FormDialog>
{/if}

{#if data.accessCan.manageKeys}
	<FormDialog
		bind:open={keyOpen}
		icon={KeyRoundIcon}
		title="New service account key"
		description="A long-lived yoal_ key for a machine. The secret is shown once; revoke it to rotate."
		action="?/createServiceAccountKey"
		submitLabel="Create key"
	>
		<Field.Group>
			<Field.Field>
				<Field.Label for="key-account">Service account</Field.Label>
				<NativeSelect.Root
					id="key-account"
					name="serviceAccountId"
					required
					bind:value={keyAccount}
					class="w-full"
				>
					<NativeSelect.Option value="">Pick a service account</NativeSelect.Option>
					{#each data.serviceAccounts as account (account.id)}
						<NativeSelect.Option value={account.id}>
							{account.name}{account.disabled ? ' (disabled)' : ''}
						</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="key-name">Key name</Field.Label>
					<Input id="key-name" name="name" required maxlength={100} placeholder="ci" />
					<Field.Description>Shown in the list and the audit log.</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="key-expiry">
						Expires in <span class="font-normal text-muted-foreground">days</span>
					</Field.Label>
					<Input id="key-expiry" name="expiresInDays" type="number" min="1" max="365" value="90" />
					<Field.Description>Service-account keys default to 90 days.</Field.Description>
				</Field.Field>
			</div>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="key-permissions">
						Permission ceiling <span class="font-normal text-muted-foreground">optional</span>
					</Field.Label>
					<Input
						id="key-permissions"
						name="permissions"
						placeholder="project:read, deployment:create"
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="key-resources">
						Resource limits <span class="font-normal text-muted-foreground">optional</span>
					</Field.Label>
					<Input
						id="key-resources"
						name="resources"
						placeholder="project:web, database:*"
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
				</Field.Field>
			</div>
		</Field.Group>
	</FormDialog>
{/if}

{#if issuedToken}
	<SecretDialog
		bind:open={tokenSecretOpen}
		title="Token for {issuedToken.accountName}"
		description="Use it as a Bearer token. It carries the account's bindings, not yours."
		value={issuedToken.accessToken}
		multiline
	>
		<p class="text-xs text-muted-foreground">
			Audience <span class="font-mono">{issuedToken.audience}</span> · expires in
			{issuedToken.expiresIn} seconds. The issuance is in the audit log as
			<span class="font-mono">service_account.impersonate</span>.
		</p>
	</SecretDialog>
{/if}

{#if createdKey}
	<SecretDialog
		bind:open={keySecretOpen}
		title="Key for {createdKey.name}"
		description="Configure the machine with this key. Only its start is kept after this dialog."
		value={createdKey.key}
	>
		<p class="text-xs text-muted-foreground">
			Service account <span class="font-mono">{createdKey.principalId}</span>
			{#if createdKey.expiresAt !== null}
				· expires {formatDateTime(createdKey.expiresAt)}
			{/if}
		</p>
	</SecretDialog>
{/if}

{#snippet permissionChips(permissions: readonly Permission[])}
	<ul class="mt-2 flex flex-wrap gap-1.5">
		{#each permissions as permission (permission)}
			<li>
				<Badge variant={riskVariant(riskByPermission.get(permission))} class="font-mono">
					{permission}
				</Badge>
			</li>
		{/each}
	</ul>
{/snippet}
