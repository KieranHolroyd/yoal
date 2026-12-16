import type { NodeRole } from '@yoal/contracts';

/**
 * The token goes to the command on stdin (`printf` is a shell builtin, so it is never on any
 * process's command line or in `ps`), not as `--token` (D453).
 */
function tokenPipe(token: string): string {
	return `printf '%s\\n' '${token}' |`;
}

/**
 * The shell line itself (D453). The token goes in on stdin, never as an argument; node.sh is
 * saved first rather than piped into sh, because stdin carries the token instead of the script.
 */
export function renderJoinCommand(input: {
	origin: string;
	hasEdge: boolean;
	networkMode: 'yoal' | 'external';
	token: string;
	roles: readonly NodeRole[];
	zone: string | null;
	name: string | null;
	address: string | null;
}): string {
	const flags = `${input.zone ? ` --zone ${input.zone}` : ''}${input.roles.length > 0 ? ` --roles ${input.roles.join(',')}` : ''}`;
	const nameArg = input.name ?? '<name>';
	const pipe = tokenPipe(input.token);
	if (!input.hasEdge) return `${pipe} sudo yoal-agent join ${input.origin} --token-file - --name edge`;
	if (input.networkMode === 'yoal')
		return `curl -fsSL ${input.origin}/install/node.sh -o yoal-node.sh && ${pipe} sudo sh yoal-node.sh --token-file - --name ${nameArg}${input.address ? ` --endpoint ${input.address}` : ''}${flags}`;
	return `${pipe} sudo yoal-agent join ${input.origin} --token-file - --name ${nameArg} --public-address ${input.address ?? '<address>:<port>'}${flags}`;
}
