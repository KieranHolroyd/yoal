/** `yoal-agent join` and `yoal-agent ai-gateway`: the subcommands that need more than a dynamic import. */

import { readNodeCredentials } from '../config.ts';
import { controlSocketFetch } from '../control-socket.ts';
import { HelperClient } from '../helper-client.ts';
import { formatEnv, JOIN_USAGE, joinNode, nodeFilePath, parseJoinArgs } from '../join.ts';

export async function runJoinCli(args: string[]): Promise<void> {
	if (args.includes('--help') || args.includes('-h')) {
		console.log(JOIN_USAGE);
		return;
	}
	const options = parseJoinArgs(args);
	if (options.networkMode === 'yoal' && !options.wireguardPublicKey) {
		// The private key stays on the node: the helper generates it and returns only the public key.
		const helper = new HelperClient(process.env.YOAL_HELPER_SOCKET?.trim() || '/run/yoal-helper/helper.sock');
		options.wireguardPublicKey = (await helper.wireguardKeygen()).publicKey;
	}
	const joined = await joinNode(options);
	process.stdout.write(formatEnv(joined));
	// Keep stdout machine-readable for `> /etc/yoal/agent.env`.
	console.error(`Wrote ${nodeFilePath(options.dataDir)}`);
}

/**
 * `yoal-agent ai-gateway`: the node token comes from the environment or `node.json` (joined
 * workers), and on the edge node control-plane calls go over its unix socket (D105).
 */
export async function runAiGatewayEntry(): Promise<void> {
	const env = process.env;
	const dataDir = (env.YOAL_DATA_DIR?.trim() || '/var/lib/yoal/agent').replace(/\/+$/, '') || '/';
	const node = readNodeCredentials(dataDir);
	const nodeToken = env.YOAL_NODE_TOKEN?.trim() || node?.token || undefined;
	const controlUrl = env.YOAL_CONTROL_URL?.trim() || node?.controlUrl;
	const controlSocket = env.YOAL_CONTROL_SOCKET?.trim();
	const fetchFn = controlUrl && controlSocket ? controlSocketFetch(globalThis.fetch, controlUrl, controlSocket) : undefined;
	const { runAiGatewayProcess } = await import('@yoal/ai-gateway/process');
	await runAiGatewayProcess({ nodeToken, fetchFn });
}
