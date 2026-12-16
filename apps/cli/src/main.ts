#!/usr/bin/env node
/**
 * Yoal CLI. Published as the `@yoal/cli` npm package and installed as the `yoal`
 * command (D33), pointing at this entrypoint.
 */
import pkg from '../package.json' with { type: 'json' };
import { ApiError, CliError, UsageError } from './errors.ts';
import { PROFILE_ENV, setProfileOverride } from './config.ts';

const invokedAs = 'yoal';

type CommandLoader = () => Promise<(argv: string[]) => Promise<void>>;

const loadPipelines = () => import('./commands/pipelines.ts');
const loadContainer = () => import('./commands/container.ts');

/**
 * Lazy command table: each command module (and its dependencies) is only evaluated when invoked,
 * keeping `--version`, `--help`, and fast commands like `status` free of unused command/parser init.
 */
const commands: Record<string, CommandLoader> = {
	login: () => import('./commands/login.ts').then((m) => m.loginCommand),
	logout: () => import('./commands/logout.ts').then((m) => m.logoutCommand),
	config: () => import('./commands/config.ts').then((m) => m.configCommand),
	profile: () => import('./commands/profile.ts').then((m) => m.profileCommand),
	deploy: () => import('./commands/deploy.ts').then((m) => m.deployCommand),
	status: () => import('./commands/status.ts').then((m) => m.statusCommand),
	usage: () => import('./commands/usage.ts').then((m) => m.usageCommand),
	docs: () => import('./commands/docs.ts').then((m) => m.docsCommand),
	doc: () => import('./commands/docs.ts').then((m) => m.docsCommand),
	projects: () => import('./commands/projects.ts').then((m) => m.projectsCommand),
	deployments: () => import('./commands/deployments.ts').then((m) => m.deploymentsCommand),
	workload: () => import('./commands/workload.ts').then((m) => m.workloadCommand),
	workloads: () => import('./commands/workload.ts').then((m) => m.workloadCommand),
	domains: () => import('./commands/domains.ts').then((m) => m.domainsCommand),
	domain: () => import('./commands/domains.ts').then((m) => m.domainsCommand),
	environments: () => import('./commands/environments.ts').then((m) => m.environmentsCommand),
	environment: () => import('./commands/environments.ts').then((m) => m.environmentsCommand),
	promote: () => import('./commands/promote.ts').then((m) => m.promoteCommand),
	rollback: () => import('./commands/rollback.ts').then((m) => m.rollbackCommand),
	logs: () => import('./commands/logs.ts').then((m) => m.logsCommand),
	container: () => loadContainer().then((m) => m.containerCommand),
	ctr: () => loadContainer().then((m) => m.containerCommand),
	shell: () => loadContainer().then((m) => m.shellCommand),
	open: () => import('./commands/open.ts').then((m) => m.openCommand),
	prune: () => import('./commands/prune.ts').then((m) => m.pruneCommand),
	runners: () => import('./commands/runners.ts').then((m) => m.runnersCommand),
	blueprint: () => import('./commands/blueprint.ts').then((m) => m.blueprintCommand),
	blueprints: () => import('./commands/blueprint.ts').then((m) => m.blueprintCommand),
	operations: () => import('./commands/operations.ts').then((m) => m.operationsCommand),
	ops: () => import('./commands/operations.ts').then((m) => m.operationsCommand),
	db: () => import('./commands/db.ts').then((m) => m.dbCommand),
	databases: () => import('./commands/db.ts').then((m) => m.dbCommand),
	storage: () => import('./commands/storage.ts').then((m) => m.storageCommand),
	s3: () => import('./commands/storage.ts').then((m) => m.storageCommand),
	broker: () => import('./commands/broker.ts').then((m) => m.brokerCommand),
	brokers: () => import('./commands/broker.ts').then((m) => m.brokerCommand),
	queue: () => import('./commands/broker.ts').then((m) => m.brokerCommand),
	ai: () => import('./commands/ai.ts').then((m) => m.aiCommand),
	k8s: () => import('./commands/k8s.ts').then((m) => m.k8sCommand),
	kubernetes: () => import('./commands/k8s.ts').then((m) => m.k8sCommand),
	function: () => import('./commands/function.ts').then((m) => m.functionCommand),
	functions: () => import('./commands/function.ts').then((m) => m.functionCommand),
	fn: () => import('./commands/function.ts').then((m) => m.functionCommand),
	jobs: () => import('./commands/jobs.ts').then((m) => m.jobsCommand),
	job: () => import('./commands/jobs.ts').then((m) => m.jobsCommand),
	cron: () => import('./commands/cron.ts').then((m) => m.cronCommand),
	run: () => loadPipelines().then((m) => m.runOrPipelineCommand),
	repo: () => loadPipelines().then((m) => m.repoCommand),
	repos: () => loadPipelines().then((m) => m.repoCommand),
	repository: () => loadPipelines().then((m) => m.repoCommand),
	workflow: () => loadPipelines().then((m) => m.workflowCommand),
	workflows: () => loadPipelines().then((m) => m.workflowCommand),
	wf: () => loadPipelines().then((m) => m.workflowCommand),
	secret: () => loadPipelines().then((m) => m.secretCommand),
	secrets: () => loadPipelines().then((m) => m.secretCommand),
	var: () => loadPipelines().then((m) => m.varCommand),
	vars: () => loadPipelines().then((m) => m.varCommand),
	events: () => import('./commands/events.ts').then((m) => m.eventsCommand),
	event: () => import('./commands/events.ts').then((m) => m.eventsCommand),
	email: () => import('./commands/email.ts').then((m) => m.emailCommand),
	mail: () => import('./commands/email.ts').then((m) => m.emailCommand),
	'backup-target': () => import('./commands/backup-target.ts').then((m) => m.backupTargetCommand),
	backupTargets: () => import('./commands/backup-target.ts').then((m) => m.backupTargetCommand),
	'log-drain': () => import('./commands/log-drain.ts').then((m) => m.logDrainCommand),
	'log-drains': () => import('./commands/log-drain.ts').then((m) => m.logDrainCommand),
	iam: () => import('./commands/iam.ts').then((m) => m.iamCommand),
	identity: () => import('./commands/identity.ts').then((m) => m.identityCommand),
	sts: () => import('./commands/sts.ts').then((m) => m.stsCommand),
	sa: () => import('./commands/service-accounts.ts').then((m) => m.serviceAccountsCommand),
	'service-account': () => import('./commands/service-accounts.ts').then((m) => m.serviceAccountsCommand),
	'service-accounts': () => import('./commands/service-accounts.ts').then((m) => m.serviceAccountsCommand),
	federation: () => import('./commands/federation.ts').then((m) => m.federationCommand),
	federations: () => import('./commands/federation.ts').then((m) => m.federationCommand),
	access: () => import('./commands/access.ts').then((m) => m.accessCommand),
	org: () => import('./commands/org.ts').then((m) => m.orgCommand),
	organization: () => import('./commands/org.ts').then((m) => m.orgCommand),
	organisation: () => import('./commands/org.ts').then((m) => m.orgCommand),
	key: () => import('./commands/access-keys.ts').then((m) => m.accessKeysCommand),
	keys: () => import('./commands/access-keys.ts').then((m) => m.accessKeysCommand),
	'access-key': () => import('./commands/access-keys.ts').then((m) => m.accessKeysCommand),
	'access-keys': () => import('./commands/access-keys.ts').then((m) => m.accessKeysCommand),
	pool: () => import('./commands/user-pools.ts').then((m) => m.userPoolsCommand),
	pools: () => import('./commands/user-pools.ts').then((m) => m.userPoolsCommand),
	'user-pool': () => import('./commands/user-pools.ts').then((m) => m.userPoolsCommand),
	'user-pools': () => import('./commands/user-pools.ts').then((m) => m.userPoolsCommand),
	'access-policy': () => import('./commands/access-policies.ts').then((m) => m.accessPoliciesCommand),
	'access-policies': () => import('./commands/access-policies.ts').then((m) => m.accessPoliciesCommand),
	registry: () => import('./commands/registry.ts').then((m) => m.registryCommand),
	images: () => import('./commands/registry.ts').then((m) => m.registryCommand),
	audit: () => import('./commands/audit.ts').then((m) => m.auditCommand),
	export: () => import('./commands/export.ts').then((m) => m.exportCommand),
	import: () => import('./commands/import.ts').then((m) => m.importCommand),
	volume: () => import('./commands/volume.ts').then((m) => m.volumeCommand),
	volumes: () => import('./commands/volume.ts').then((m) => m.volumeCommand),
	'disk-pool': () => import('./commands/disk-pool.ts').then((m) => m.diskPoolCommand),
	'disk-pools': () => import('./commands/disk-pool.ts').then((m) => m.diskPoolCommand),
	ha: () => import('./commands/ha.ts').then((m) => m.haCommand),
	doctor: () => import('./commands/doctor.ts').then((m) => m.doctorCommand),
	fleet: () => import('./commands/fleet.ts').then((m) => m.fleetCommand),
	nodes: () => import('./commands/nodes.ts').then((m) => m.nodesCommand),
	node: () => import('./commands/nodes.ts').then((m) => m.nodesCommand),
	scale: () => import('./commands/scale.ts').then((m) => m.scaleCommand),
	upgrade: () => import('./commands/upgrade.ts').then((m) => m.upgradeCommand),
	wrangler: () => import('./commands/wrangler.ts').then((m) => m.wranglerCommand),
	completion: () => import('./completion.ts').then((m) => (argv: string[]) => completionCommand(m, argv)),
};

/** `yoal completion bash|zsh|fish`: generated from the command table above (D332). */
async function completionCommand(m: typeof import('./completion.ts'), argv: string[]): Promise<void> {
	const shell = argv.find((arg) => !arg.startsWith('-'));
	if (argv.includes('--help') || argv.includes('-h') || !shell) {
		console.log(`Usage: ${invokedAs} completion <${m.COMPLETION_SHELLS.join('|')}>

Print a shell completion script. Commands and their aliases complete at the first word;
subcommands complete at the second word, read from each command's own --help.

  bash   source <(${invokedAs} completion bash)          # add to ~/.bashrc
  zsh    source <(${invokedAs} completion zsh)           # add to ~/.zshrc, after compinit
  fish   ${invokedAs} completion fish > ~/.config/fish/completions/${invokedAs}.fish`);
		if (!shell && !argv.includes('--help') && !argv.includes('-h')) process.exitCode = 1;
		return;
	}
	if (!(m.COMPLETION_SHELLS as readonly string[]).includes(shell))
		throw new UsageError(`Unknown shell "${shell}". Use one of: ${m.COMPLETION_SHELLS.join(', ')}.`);
	process.stdout.write(
		m.completionScript(shell as (typeof m.COMPLETION_SHELLS)[number], {
			commands: Object.keys(commands),
			descriptions: m.descriptionsFromHelp(help),
			program: invokedAs,
		}),
	);
}

/** Hidden: the subcommands of one command, one per line, for the completion scripts. */
async function completeWords(word: string | undefined): Promise<void> {
	const { PASSTHROUGH_COMMANDS, captureUsage, subcommandsFromUsage } = await import('./completion.ts');
	if (!word) {
		console.log(Object.keys(commands).sort().join('\n'));
		return;
	}
	if (word === 'completion') {
		const { COMPLETION_SHELLS } = await import('./completion.ts');
		console.log(COMPLETION_SHELLS.join('\n'));
		return;
	}
	const loadHandler = commands[word];
	if (!loadHandler || PASSTHROUGH_COMMANDS.has(word)) return;
	try {
		const names = subcommandsFromUsage(await captureUsage(await loadHandler()));
		if (names.length) console.log(names.join('\n'));
	} catch {
		// Completion never prints errors.
	}
}

const help = `${invokedAs} ${pkg.version} — deploy to your own Yoal cloud

Usage: ${invokedAs} <command> [options]

Commands:
  login [--url <platform>] [--token <key>]  Sign in (browser by default)
  logout [--all]                             Forget the API key (settings are kept)
  config [list|get|set|unset|path]           Inspect or change persistent settings
  profile [list|add|use|remove|show|current] Manage profiles for multiple deployments
  deploy [dir] [options]                     Zip and deploy a directory (wrangler-aware)
  wrangler <args…>                           Run wrangler locally (installs it if needed)
  completion <bash|zsh|fish>                 Print a shell completion script
  docs [list|search|read|context]            Search and read the Yoal docs offline; built for AI agents (\`yoal docs --help\`)
  status [project]                           Fleet health, or one project's status
  usage [project]                            Usage and quota percentages (showback)
  projects                                   List projects
  projects delete|restore|purge <slug…>      Bulk actions: shows the plan, then asks
  projects trash                             List the trash with purge dates
  deployments <project>                      List deployments
  workload [show|set|reset|capacity]         Runtime spec: command, image, port, memory, idle stop (\`yoal workload --help\`)
  environments [list|create|update|remove|promote]  Named environments and their pointers
  domains [list|add|check|remove]            Custom project domains and DNS verification
  promote <project> <deploymentId>           Move production to a deployment
  rollback <project>                         Move production back one deployment
  logs [scope…] [-q <query>] [-f]           Search, follow, group and compare logs (\`yoal logs --help\`)
  container [inspect|ls|cat|cp|restart] <p>  Inspect a container project, read its files, restart it (\`yoal container --help\`)
  shell <project>                            Interactive shell inside a container project
  open <project>                             Open the site in a browser
  prune [--apply] [--plan <id>]              Find and remove orphaned data (dry run by default)
  runners prune                              Delete stale GitHub Actions runner registrations
  registry prune                             Delete old registry tags by retention
  volume prune                               Delete old unpinned volume snapshots
  operations [list|show|watch|cancel]        Inspect and follow bulk and prune operations
  blueprint <validate|plan|apply> [file]     Declare a stack in one file; plan shows the diff, apply runs it
  db [list|create|info|attach|detach|…]      Managed PostgreSQL databases (\`yoal db --help\`)
  upgrade <plan|apply|rollback>              Preflight, install or roll back the platform
  storage [list|create|info|buckets|…]       Managed S3-compatible object storage (\`yoal storage --help\`)
  broker [list|create|info|attach|…]         Managed queue brokers, NATS with JetStream (\`yoal broker --help\`)
                                             Queue tools: send, peek, redrive, queue-purge, …
  ai [catalogue|models|servers]              Managed AI models and CPU model servers (\`yoal ai --help\`)
  k8s [list|create|get|kubeconfig|token|…]   Managed Kubernetes (k3s) clusters; kubectl via \`yoal k8s kubeconfig\` (\`yoal k8s --help\`)
  function [invoke|cron]                     Test a function on its node: a request, or a cron run now (\`yoal function --help\`)
  jobs [list|create|run|runs|logs|…]       Cron jobs and manual commands on an app (\`yoal jobs --help\`)
  run <project> -- <command…>               Run a one-off command against the app's current release
  cron [list|create|run|runs|preview|all|…]  Call URLs, database functions, queues, functions, apps and jobs on a timetable (\`yoal cron --help\`)
  repo [list|show|add|remove]                Git repositories for pipelines (\`yoal repo --help\`)
  run [list|view|watch|logs|cancel|rerun]    Pipeline runs: jobs, steps, logs (\`yoal run --help\`)
  workflow [dispatch|run|lint]               Start a workflow, run a local file, or lint one (\`yoal workflow --help\`)
  secret|var [list|set|rm] <repo>            Pipeline secrets and variables (\`yoal secret --help\`)
  events [list|create|test|deliveries|…]    Publish platform events (uploads, alerts, deploys, backups) to a function queue (\`yoal events --help\`)
  email [status|domains|send|log|…]          Send email from your own domains, a self-hosted SES (\`yoal email --help\`)
  backup-target [list|add|test|remove]       Where backups are written (\`yoal backup-target --help\`)
  log-drain [list|create|test|update|…]      Forward logs to a webhook or OTLP receiver (\`yoal log-drain --help\`)
  iam [roles|bindings|groups|bind|…]         Roles, bindings and groups, and why access is allowed (\`yoal iam --help\`)
  identity token [--audience <aud>]          Workload token for Yoal or a cloud audience (\`yoal identity --help\`)
  sts exchange --subject-token-file <path>   Exchange a subject token for a short-lived Yoal token (\`yoal sts --help\`)
  sa [list|create|disable|enable|delete|…]   Service accounts, tokens and keys; secrets print once (\`yoal sa --help\`)
  federation [list|create|delete]            Map an OIDC issuer to a service account (\`yoal federation --help\`)
  access [request|approve|deny]              Just-in-time access requests (\`yoal access --help\`)
  org switch <org-id>                        Switch the active organisation for this session
  key [list|create|revoke]                   Access keys; the secret is printed once (\`yoal key --help\`)
  pool [list|create|disable|clients]         Managed user pools and their OIDC clients (\`yoal pool --help\`)
  access-policy [list|create|assign]         Yoal Access allow/deny policies (\`yoal access-policy --help\`)
  registry [status|login|repos|credentials|deploy]  The platform registry, private registry logins, image deploys (\`yoal registry --help\`)
  audit [--from] [--to] [--all]              Org audit log, newest first, with a date range and paging
  export [--out <file>] [--project <slug>]   Write the org's configuration to one YAML/JSON file; no data, no secret values
  import <file> [--apply] [--secrets <f>]   Recreate an export's configuration here (create-only; plan by default)
  volume [list|show|snapshot|restore|…]      Persistent app volumes and their snapshots (\`yoal volume --help\`)
  disk-pool [list|show|create|remove-disk|…]  Disks joined into one pooled filesystem, replicas, witness (\`yoal disk-pool --help\`)
  ha status                                  Failover controller: lease, lost nodes, recent failovers (platform admin)
  ha init --profile <ha|ha-dr|single>        Turn HA on or off as one profile, after its preflight (platform admin)
  ha preflight [--profile <p>]               Every HA check with the exact fix; changes nothing
  ha drill <scenario>|--all                  Run catalogue drills on named resources; measure RTO and RPO
  doctor                                     Check the whole fleet: nodes, HA, edge, certs, backups (exit 1 on fail)
  ha control [status|promote|enrol]          Control-plane standby: roles, epochs, promotion, enrolment (platform admin)
  scale <project> [copies] [--auto --min --max --cpu]  Run more or fewer copies, or let Yoal decide (\`yoal scale --help\`)
  fleet [status|rebalance|move|links|link-test]  Node utilisation, rebalancing, and latency/throughput between nodes (\`yoal fleet --help\`)
  nodes [update|rollout]                     Update one node, or the fleet in waves: plan, start, status, resume, cancel (\`yoal nodes --help\`)

Global:
  --profile <name>  Use a saved profile (also ${PROFILE_ENV})
  -h, --help        Show help (also works per command)
  -v, --version     Print the version

Environment:
  YOAL_URL              Platform URL, e.g. https://control.example.com (overrides the config)
  YOAL_TOKEN            API key (overrides the config)
  YOAL_CONTENT_DOMAIN   Domain deployed sites use, e.g. sites.example.com (overrides the config)
  YOAL_PROFILE          Profile to use (overrides the active profile)

Settings and credentials are stored per profile at ~/.config/yoal/config.json with
mode 0600. With one profile commands use it automatically; with several, run
\`yoal profile use <name>\` or pass --profile. \`logout\` removes only the selected
profile's API key; \`logout --all\` removes the file.

Bulk and prune commands exit 0 when everything succeeded, 3 when some items failed,
and 1 when the run failed or was cancelled. Ctrl-C detaches: the run keeps going on
the server and \`yoal operations watch <id>\` picks it up again.`;

async function run(): Promise<void> {
	let argv: string[];
	try {
		const extracted = extractProfileFlag(process.argv.slice(2));
		argv = extracted.argv;
		if (extracted.profile !== undefined) setProfileOverride(extracted.profile);
	} catch (error) {
		const cliError = toCliError(error);
		console.error(`${invokedAs}: ${cliError.message}`);
		process.exitCode = cliError.exitCode;
		return;
	}
	const [command, ...rest] = argv;
	const wantsJson = argv.some((arg) => arg === '--json' || arg.startsWith('--json='));

	if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
		if (command === 'help' && rest[0] && commands[rest[0]]) {
			const handler = await commands[rest[0]]!();
			await handler(['--help']);
			return;
		}
		console.log(help);
		return;
	}
	if (command === '--version' || command === '-v' || command === 'version') {
		console.log(pkg.version);
		return;
	}
	if (command === '__complete') {
		await completeWords(rest[0]);
		return;
	}

	const loadHandler = commands[command];
	if (!loadHandler) {
		if (command === 'agent') {
			console.error(
				`${invokedAs}: 'agent join' is handled by the Yoal agent installer, not the CLI.`,
			);
		} else {
			const { BUILTIN_WORDS, suggestCommand } = await import('./completion.ts');
			const suggestion = suggestCommand(command, [...Object.keys(commands), ...BUILTIN_WORDS]);
			console.error(`${invokedAs}: '${command}' is not a command. Run \`${invokedAs} --help\`.`);
			if (suggestion) console.error(`Did you mean \`${invokedAs} ${suggestion}\`?`);
		}
		process.exitCode = 1;
		return;
	}

	try {
		const handler = await loadHandler();
		await handler(rest);
	} catch (error) {
		const cliError = toCliError(error);
		if (wantsJson) {
			const payload: Record<string, unknown> = {
				error: {
					code: cliError.code,
					message: cliError.message,
					suggestions: cliError.suggestions,
				},
			};
			if (cliError instanceof ApiError) {
				payload.error = {
					...(payload.error as Record<string, unknown>),
					status: cliError.status,
					...(cliError.requestId ? { requestId: cliError.requestId } : {}),
					...(cliError.errorId ? { errorId: cliError.errorId } : {}),
					...(cliError.reference ? { reference: cliError.reference } : {}),
				};
			}
			console.error(JSON.stringify(payload, null, 2));
		} else {
			console.error(`${invokedAs}: ${cliError.message}`);
			for (const suggestion of cliError.suggestions) console.error(`  ${suggestion}`);
			if (cliError instanceof ApiError) {
				// D331: the request id on every failure; a 5xx also gets the id to quote to an admin.
				if (cliError.requestId) console.error(`Request ID: ${cliError.requestId}`);
				if (cliError.status >= 500 && cliError.reference)
					console.error(`Reference: ${cliError.reference} (quote it to your platform admin)`);
			}
		}
		if (process.env.YOAL_DEBUG === '1') console.error(cliError);
		process.exitCode = cliError.exitCode;
	}
}

/**
 * Pull the global `--profile` option out of argv before a command parses its own
 * flags. `--profile` may appear before or after the command, but never after `--`.
 */
function extractProfileFlag(argv: string[]): { argv: string[]; profile?: string } {
	const rest: string[] = [];
	let profile: string | undefined;
	let flagsDone = false;

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (flagsDone) {
			rest.push(token);
			continue;
		}
		if (token === '--') {
			flagsDone = true;
			rest.push(token);
			continue;
		}
		if (token === '--profile') {
			const value = argv[i + 1];
			if (value === undefined) throw new UsageError('Option --profile needs a value.');
			profile = value;
			i++;
			continue;
		}
		if (token.startsWith('--profile=')) {
			profile = token.slice('--profile='.length);
			if (!profile) throw new UsageError('Option --profile needs a value.');
			continue;
		}
		rest.push(token);
	}

	return { argv: rest, profile };
}

function toCliError(error: unknown): CliError {
	if (error instanceof CliError) return error;
	if (error instanceof Error) {
		const wrapped = new CliError(error.message);
		wrapped.stack = error.stack;
		return wrapped;
	}
	return new CliError(String(error));
}

await run();
