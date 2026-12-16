<script lang="ts">
	import type { HaRolesView } from '@yoal/contracts';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Card from '#lib/components/ui/card/index.js';

	/**
	 * Who holds what in the HA picture (D444): each node's control-plane role and the database
	 * primaries and replicas on it, the arbiter beside them, and a mark on the nodes whose roles
	 * changed in the last failover or switchover (also an activity in the notification centre).
	 */
	let { roles }: { roles: HaRolesView | null } = $props();

	const holders = $derived(
		(roles?.nodes ?? []).filter(
			(node) =>
				node.control ||
				node.databasePrimaries.length > 0 ||
				node.databaseReplicas.length > 0 ||
				node.changed
		)
	);
	const controlVariant = (role: string) =>
		role === 'primary' ? 'success' : role === 'standby' ? 'info' : 'warning';
</script>

<Card.Root>
	<Card.Header>
		<Card.Title>High-availability roles</Card.Title>
		<Card.Description>
			Which node runs the control plane and which stand by, where each database's primary and
			replicas run, and what the arbiter is. A node marked <em>changed</em> took or gave up a role in
			the last failover.
		</Card.Description>
	</Card.Header>
	<Card.Content class="flex flex-col gap-3 text-sm">
		{#if !roles}
			<p class="text-muted-foreground">Only a platform admin role can read the HA roles.</p>
		{:else}
			<div class="flex flex-wrap items-center gap-2 text-xs">
				<span class="text-muted-foreground">Arbiter:</span>
				{#if roles.arbiter}
					<Badge
						variant={roles.arbiter.ok === true
							? 'success'
							: roles.arbiter.ok === false
								? 'danger'
								: 'neutral'}
					>
						{roles.arbiter.kind}{roles.arbiter.ok === true
							? ', conditional writes ok'
							: roles.arbiter.ok === false
								? ', not usable'
								: ''}
					</Badge>
					{#if roles.arbiter.detail && roles.arbiter.ok !== true}<span class="text-muted-foreground"
							>{roles.arbiter.detail}</span
						>{/if}
				{:else}
					<span class="text-muted-foreground">none (control-plane standby is off)</span>
				{/if}
				<span class="ml-auto text-muted-foreground">
					{roles.lastChangeAt
						? `Last role change ${new Date(roles.lastChangeAt).toLocaleString()}`
						: 'No role change recorded'}
				</span>
			</div>
			{#if holders.length === 0}
				<p class="text-muted-foreground">No node holds a control-plane or database role yet.</p>
			{:else}
				<div class="overflow-x-auto">
					<table class="w-full text-sm">
						<thead class="text-left text-xs tracking-wide text-muted-foreground uppercase">
							<tr class="border-b">
								<th class="px-2 py-2">Node</th>
								<th class="px-2 py-2">Control plane</th>
								<th class="px-2 py-2">Database primaries</th>
								<th class="px-2 py-2">Database replicas</th>
							</tr>
						</thead>
						<tbody>
							{#each holders as node (node.nodeId)}
								<tr class="border-b align-top last:border-0">
									<td class="px-2 py-2">
										<div class="flex flex-wrap items-center gap-1.5">
											<span class="font-medium">{node.name}</span>
											{#if node.changed}
												<Badge
													variant="warning"
													title={`Changed ${new Date(node.changed.at).toLocaleString()}: ${node.changed.before.join(', ') || 'no role'} → ${node.changed.after.join(', ') || 'no role'}`}
												>
													changed
												</Badge>
											{/if}
										</div>
									</td>
									<td class="px-2 py-2">
										{#if node.control}
											<Badge variant={controlVariant(node.control)}>{node.control}</Badge>
										{:else}
											<span class="text-xs text-muted-foreground">—</span>
										{/if}
									</td>
									<td class="px-2 py-2">
										<div class="flex flex-wrap gap-1">
											{#each node.databasePrimaries as db (db.id)}
												<Badge variant="outline" class="font-mono text-[11px]">{db.name}</Badge>
											{:else}
												<span class="text-xs text-muted-foreground">—</span>
											{/each}
										</div>
									</td>
									<td class="px-2 py-2">
										<div class="flex flex-wrap gap-1">
											{#each node.databaseReplicas as db (db.id)}
												<Badge variant="secondary" class="font-mono text-[11px]" title={db.status}
													>{db.name} · {db.status}</Badge
												>
											{:else}
												<span class="text-xs text-muted-foreground">—</span>
											{/each}
										</div>
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		{/if}
	</Card.Content>
</Card.Root>
