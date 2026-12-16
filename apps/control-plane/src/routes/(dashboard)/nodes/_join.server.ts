import {
	nodeRoleSchema,
	nodeZoneSchema,
	parseLabelList,
	parseTaintList,
	type NodeRole,
	type NodeTaint,
	type Principal
} from '@yoal/contracts';
import { CoreError } from '@yoal/core';
import { core } from '#lib/server/core.js';

/**
 * The join command for a new machine, shared by Nodes → Add a machine and the high availability
 * setup. The token works once and expires after an hour; the roles it names are the only ones the
 * join may take. The first node to join becomes the edge and takes no flags.
 */

export interface JoinCommandInput {
	/** `yoal` installs the agent and dials out; `external` joins over a network the edge already reaches. */
	networkMode: 'yoal' | 'external';
	roles: NodeRole[];
	/** The failure domain to join in; blank joins in `default`. */
	zone?: string | null;
	/** The machine's name; blank leaves `<name>` for the operator to fill in. */
	name?: string | null;
	/**
	 * `host:port` the edge reaches this machine on (an existing private network) or, on Yoal's
	 * network, the underlay endpoint other nodes dial; blank leaves a placeholder (external) or
	 * lets the node find one (Yoal network).
	 */
	address?: string | null;
	/** `key=value` labels and `key=value:NoSchedule` taints the node starts with (D454). */
	labels?: string | null;
	taints?: string | null;
}

export interface JoinCommand {
	token: string;
	command: string;
	expiresAt: string;
	roles: NodeRole[];
	zone: string | null;
}

/** Names go on a shell command line: keep them to what a hostname allows. */
const NODE_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
/** `host:port`, `[v6]:port` or a bare host; nothing a shell would interpret. */
const NODE_ADDRESS = /^(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;

/**
 * The token goes to the command on stdin (`printf` is a shell builtin, so it is never on any
 * process's command line or in `ps`), not as `--token` (D453).
 */
function tokenPipe(token: string): string {
	return `printf '%s\n' '${token}' |`;
}

export function parseRoles(values: readonly unknown[]): NodeRole[] {
	const roles: NodeRole[] = [];
	for (const value of values) {
		if (typeof value !== 'string') continue;
		for (const part of value.split(',')) {
			const role = part.trim();
			if (!role) continue;
			if (!nodeRoleSchema.safeParse(role).success)
				throw new CoreError(
					'validation',
					`Unknown role "${role}": use ingress, control, compute, data or build.`,
					422
				);
			if (!roles.includes(role as NodeRole)) roles.push(role as NodeRole);
		}
	}
	return roles;
}

export function createJoinCommand(principal: Principal, input: JoinCommandInput): JoinCommand {
	const zone = input.zone?.trim() || null;
	if (zone && !nodeZoneSchema.safeParse(zone).success)
		throw new CoreError(
			'validation',
			'A zone is 1–32 lowercase letters, digits and single hyphens.',
			422
		);
	const name = input.name?.trim() || null;
	if (name && !NODE_NAME.test(name))
		throw new CoreError(
			'validation',
			'A machine name is letters, digits and hyphens, at most 63 characters.',
			422
		);

	const address = input.address?.trim() || null;
	if (address && !NODE_ADDRESS.test(address))
		throw new CoreError(
			'validation',
			'The address is host:port (or a bare host), without a scheme or path.',
			422
		);
	const labels = input.labels?.trim() ? parseLabelList(input.labels) : {};
	if (!labels)
		throw new CoreError(
			'validation',
			'Labels are key=value pairs separated by commas or lines (lowercase keys; yoal.io/ is reserved).',
			422
		);
	const taints: NodeTaint[] | null = input.taints?.trim() ? parseTaintList(input.taints) : [];
	if (!taints)
		throw new CoreError(
			'validation',
			'Taints are key=value:NoSchedule (or :PreferNoSchedule) entries separated by commas or lines.',
			422
		);

	// The first node to join becomes the edge; later ones are workers and need an address the edge
	// can proxy to (see /nodes/vpn for the WireGuard walkthrough).
	const hasEdge = core.nodes.list(principal).some((node) => node.mode === 'edge');
	const origin = core.ctx.config.platformOrigin;
	// Labels and taints ride the token, so the command line stays short and the join applies them.
	const token = core.nodes.createJoinToken(principal, hasEdge ? undefined : 'edge', {
		roles: input.roles,
		labels,
		taints
	});
	// The token's roles, not the form's: in an HA fleet a token asked for none allows
	// ingress,compute,data (D302), and the line says so.
	const flags = `${zone ? ` --zone ${zone}` : ''}${token.roles.length > 0 ? ` --roles ${token.roles.join(',')}` : ''}`;
	const nameArg = name ?? '<name>';
	const pipe = tokenPipe(token.token);
	// node.sh reads the token from stdin (`--token-file -`), so it is saved first rather than piped
	// into sh: stdin carries the token instead of the script.
	const command = !hasEdge
		? `${pipe} sudo yoal-agent join ${origin} --token-file - --name edge`
		: input.networkMode === 'yoal'
			? `curl -fsSL ${origin}/install/node.sh -o yoal-node.sh && ${pipe} sudo sh yoal-node.sh --token-file - --name ${nameArg}${address ? ` --endpoint ${address}` : ''}${flags}`
			: `${pipe} sudo yoal-agent join ${origin} --token-file - --name ${nameArg} --public-address ${address ?? '<address>:<port>'}${flags}`;
	return { token: token.token, command, expiresAt: token.expiresAt, roles: token.roles, zone };
}
