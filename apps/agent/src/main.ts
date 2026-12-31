/**
 * The `yoal-agent` entry point: subcommand dispatch and the node agent start-up. The agent itself is
 * `AgentRuntime` in agent/agent-runtime.ts, with one file per concern beside it (agent/README.md).
 *
 * Every subcommand is dynamically imported so the single multi-call binary (`yoal-agent`,
 * `yoal-agent mail|identity|dataplane|ai-gateway|studio|builder|storage|pipeline-step|join`) only
 * evaluates the module graph it actually needs (docs/IDLE-COST.md H7).
 */

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
	const [{ loadConfig }, { controlSocketFetch }, { AgentRuntime }, { directUploadHost }] = await Promise.all([
		import('./config.ts'),
		import('./control-socket.ts'),
		import('./agent/agent-runtime.ts'),
		import('@yoal/contracts'),
	]);
	const config = loadConfig();
	// Edge node: reach the control plane on its socket, never through our own Caddy (D105).
	if (config.controlSocket)
		globalThis.fetch = controlSocketFetch(
			globalThis.fetch,
			config.controlUrl,
			config.controlSocket,
			config.contentDomain ? directUploadHost(config.contentDomain) : null,
		);
	const runtime = new AgentRuntime(config);
	await runtime.run();
}

if (import.meta.main) {
	// `bun src/main.ts join …` has the script at argv[1]; a compiled binary may not.
	const subcommand = (name: string) => (process.argv[2] === name ? 2 : process.argv[1] === name ? 1 : -1);
	const joinIndex = subcommand('join');
	const storageIndex = subcommand('storage');
	if (subcommand('dataplane') >= 0) {
		// Isolated node-local data-path process (docs/HA-PLANES.md H30), run by yoal-dataplane.service.
		// Owns ServiceForwarder, ReplicaLinkForwarder and PublicDatabaseProxy so yoal-agent restarts
		// never drop live workload/database connections.
		const { runDataplaneProcess } = await import('./dataplane.ts');
		await runDataplaneProcess().catch((error: unknown) => {
			console.error(`[yoal-agent dataplane] fatal: ${errorText(error)}`);
			process.exit(1);
		});
	} else if (subcommand('mail') >= 0) {
		// Email's MTA (docs/EMAIL.md), run by yoal-mail.service in its own cgroup. It reads no agent
		// config and never sees the node token: the agent feeds it over /run/yoal/mail.sock.
		const [{ runMailProcess }, { BUILD_VERSION }] = await Promise.all([import('@yoal/mail/process'), import('./build-version.ts')]);
		await runMailProcess(BUILD_VERSION).catch((error: unknown) => {
			console.error(`[yoal-agent mail] fatal: ${errorText(error)}`);
			process.exit(1);
		});
	} else if (subcommand('identity') >= 0) {
		// The separate user-pool identity process (docs/IAM.md §11.2), run by yoal-identity.service
		// in its own cgroup. Same signed binary as yoal-mail; no agent config or node token.
		const { runIdentityProcess } = await import('@yoal/identity/process');
		await runIdentityProcess().catch((error: unknown) => {
			console.error(`[yoal-agent identity] fatal: ${errorText(error)}`);
			process.exit(1);
		});
	} else if (subcommand('ai-gateway') >= 0) {
		// The OpenAI-compatible inference gateway (docs/AI.md §7.1), run by yoal-ai-gateway.service
		// on ingress nodes in its own cgroup. It reads only the node token and control-plane address.
		const { runAiGatewayEntry } = await import('./agent/subcommands.ts');
		await runAiGatewayEntry().catch((error: unknown) => {
			console.error(`[yoal-agent ai-gateway] fatal: ${errorText(error)}`);
			process.exit(1);
		});
	} else if (subcommand('studio') >= 0) {
		// The native database studio process (plan 22), run by yoal-studio.service in its own
		// cgroup. It reads no agent config and never sees the node token.
		const { runStudioProcess } = await import('./studio/process.ts');
		await runStudioProcess().catch((error: unknown) => {
			console.error(`[yoal-agent studio] fatal: ${errorText(error)}`);
			process.exit(1);
		});
	} else if (storageIndex >= 0) {
		// Root-only node storage moves (D48), run by yoal-storage.service.
		const { runStorageCli } = await import('./storage-apply.ts');
		process.exitCode = await runStorageCli(process.argv.slice(storageIndex + 1));
	} else if (subcommand('pipeline-step') >= 0) {
		// The in-job Pipelines step runner (docs/PIPELINES.md W5), started by the Builder inside a job
		// container or sandbox unit. It reads no agent config: only job.json and the job token.
		const { runPipelineStep } = await import('@yoal/builder');
		const code = await runPipelineStep(process.argv[subcommand('pipeline-step') + 1]).catch((error: unknown) => {
			console.error(`[yoal-agent pipeline-step] fatal: ${errorText(error)}`);
			return 1;
		});
		process.exit(code);
	} else if (subcommand('builder') >= 0) {
		// The git Builder ships inside the agent binary so every node can build (D47). It runs as its
		// own unit (`yoal-builder.service`), never inside the agent's sandbox or memory budget.
		const { runBuilder } = await import('@yoal/builder');
		await runBuilder().catch((error: unknown) => {
			console.error(`[yoal-agent builder] fatal: ${errorText(error)}`);
			process.exitCode = 1;
		});
	} else if (joinIndex >= 0) {
		const { runJoinCli } = await import('./agent/subcommands.ts');
		await runJoinCli(process.argv.slice(joinIndex + 1)).catch((error: unknown) => {
			console.error(`yoal-agent join: ${errorText(error)}`);
			process.exitCode = 1;
		});
	} else {
		main().catch((error: unknown) => {
			console.error(`[yoal-agent] fatal: ${errorText(error)}`);
			process.exitCode = 1;
		});
	}
}
