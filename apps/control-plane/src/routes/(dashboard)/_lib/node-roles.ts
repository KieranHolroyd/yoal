import { nodeRoles, type NodeRole } from '@yoal/contracts';

/**
 * Node roles in plain words, for every page that shows or edits them (Nodes, Topology and the
 * high availability setup). The role id (`ingress`, `data`…) is what commands, blueprints and the
 * API take; these are the names a person reads.
 */
export const nodeRoleCopy: Readonly<Record<NodeRole, { label: string; does: string }>> = {
	ingress: {
		label: 'Serves traffic',
		does: 'Answers web requests and holds the certificates.'
	},
	compute: {
		label: 'Runs apps',
		does: 'Runs your app copies.'
	},
	data: {
		label: 'Holds data',
		does: 'Runs databases, their replicas and storage.'
	},
	control: {
		label: 'Control plane',
		does: 'Can run this dashboard and the scheduler, as the primary or a standby.'
	},
	build: {
		label: 'Builds',
		does: 'May run git builds.'
	}
};

/** Roles in the order pages list them. */
export const NODE_ROLE_ORDER: readonly NodeRole[] = nodeRoles;

/** What a new machine is for, as Add a machine offers it. `roles` is what the join token allows. */
export const NODE_PRESETS = [
	{
		id: 'worker',
		title: 'Run apps and databases',
		summary: 'An extra machine for your workloads. The usual choice.',
		// No roles on the token: the node joins as compute and data, as it always has.
		roles: [] as NodeRole[]
	},
	{
		id: 'member',
		title: 'A full member, for high availability',
		summary:
			'Also serves traffic and can stand in for the control plane. It receives the shared certificate and session secrets, so use a machine you trust.',
		roles: ['ingress', 'compute', 'data', 'control'] as NodeRole[]
	},
	{
		id: 'custom',
		title: 'Choose the roles',
		summary: 'Pick exactly what this machine may run.',
		roles: [] as NodeRole[]
	}
] as const;
export type NodePresetId = (typeof NODE_PRESETS)[number]['id'];
