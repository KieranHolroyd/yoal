import { nodeRoleSchema, nodeZoneSchema, type NodeRole, type Principal } from '@yoal/contracts';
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

	// The first node to join becomes the edge; later ones are workers and need an address the edge
	// can proxy to (see /nodes/vpn for the WireGuard walkthrough).
	const hasEdge = core.nodes.list(principal).some((node) => node.mode === 'edge');
	const origin = core.ctx.config.platformOrigin;
	const token = core.nodes.createJoinToken(principal, hasEdge ? undefined : 'edge', {
		roles: input.roles
	});
	// The token's roles, not the form's: in an HA fleet a token asked for none allows
	// ingress,compute,data (D302), and the line says so.
	const flags = `${zone ? ` --zone ${zone}` : ''}${token.roles.length > 0 ? ` --roles ${token.roles.join(',')}` : ''}`;
	const nameArg = name ?? '<name>';
	const command = !hasEdge
		? `sudo yoal-agent join ${origin} --token ${token.token} --name edge`
		: input.networkMode === 'yoal'
			? `curl -fsSL ${origin}/install/node.sh | sudo sh -s -- --token ${token.token} --name ${nameArg}${flags}`
			: `sudo yoal-agent join ${origin} --token ${token.token} --name ${nameArg} --public-address <tunnel-ip>:<port>${flags}`;
	return { token: token.token, command, expiresAt: token.expiresAt, roles: token.roles, zone };
}
