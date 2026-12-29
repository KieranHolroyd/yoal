import type { ApiClient } from '../api.ts';
import { parseArgs, requirePositional, type FlagSpec, type ParsedArgs } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import {
	ROLLOUT_LIMITS,
	ROLLOUT_STRATEGIES,
	formatRollout,
	formatRolloutList,
	formatRolloutPlan,
	resolveNode,
	rolloutChanges,
	rolloutExitCode,
	wholeFlag,
	type RolloutCreateInput,
	type RolloutStrategy,
	type RolloutView,
} from '../node-rollouts.ts';
import { printJson, renderTable } from '../output.ts';
import { authenticatedClient } from './common.ts';
import { confirmOrRefuse } from './run-operation.ts';

const flags: FlagSpec = {
	json: { type: 'boolean' },
	yes: { type: 'boolean', short: 'y' },
	wait: { type: 'boolean' },
	strategy: { type: 'string' },
	batch: { type: 'string' },
	drain: { type: 'boolean' },
	canary: { type: 'boolean' },
	soak: { type: 'string' },
	'max-failures': { type: 'string' },
	node: { type: 'string', multiple: true },
	'skip-failed': { type: 'boolean' },
	limit: { type: 'string' },
	zone: { type: 'string' },
	region: { type: 'string' },
	force: { type: 'boolean' },
	name: { type: 'string' },
	roles: { type: 'string' },
	help: { type: 'boolean', short: 'h' },
};

const NODE_ROLES = ['ingress', 'control', 'compute', 'data', 'build'];

const enrolUsage = `Usage: yoal nodes enrol [--name <name>] [--zone <zone>] [--roles <role,...>] [--json]

Create a single-use join token (one hour) and print the node.sh line for the new machine (platform
admin), with its --zone and --roles. --roles lists the roles a join with this token may take:
ingress, control, compute, data, build. node.sh --roles may ask for a subset, never more. Without
--roles the token allows none and the node joins with the default roles (compute, data); once the
fleet is HA (Workloads plane ha/ha-dr, or YOAL_FEATURE_INGRESS_SET on) the default is ingress,
compute, data. --zone is the new machine's failure domain; without it the node lands in zone
"default", which an HA fleet warns about (HA needs members in two zones).`;

/** A zone, as the control plane accepts it (`nodeZoneSchema`). */
const ZONE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** The node.sh line a token is for; the token goes in a file, never on the command line. */
export function enrolCommandLine(origin: string, name: string | null, roles: string[], zone: string | null = null): string {
	return `curl -fsSL ${origin.replace(/\/+$/, '')}/install/node.sh -o node.sh && sudo sh node.sh --token-file <file> --name ${name ?? '<name>'}${zone ? ` --zone ${zone}` : ''}${roles.length > 0 ? ` --roles ${roles.join(',')}` : ''}`;
}

/** The `yoal nodes enrol` text: the token, its roles and the one line to run, plus the zone warning (D302). */
export function formatEnrol(
	origin: string,
	result: { token: string; expiresAt: string; roles: string[]; fleetHa: boolean },
	name: string | null,
	zone: string | null,
): { out: string; warning: string | null } {
	const out = [
		`Join token (single use, until ${result.expiresAt}): ${result.token}`,
		`Allowed roles: ${result.roles.length > 0 ? result.roles.join(', ') : 'none (the node joins as compute, data)'}`,
		'Save the token to a file on the new machine, then run:',
		`  ${enrolCommandLine(origin, name, result.roles, zone)}`,
	].join('\n');
	const warning =
		result.fleetHa && !zone
			? 'Warning: no --zone, so this node lands in zone "default". HA needs members in at least two zones: pass --zone <zone>, or move it later with yoal nodes set <node> --zone <zone>.'
			: null;
	return { out, warning };
}

/** `--zone`, checked as the control plane checks it; null when absent or blank. */
export function parseEnrolZone(raw: string | undefined): string | null {
	const zone = raw?.trim() || null;
	if (zone !== null && (zone.length > 32 || !ZONE.test(zone)))
		throw new UsageError('--zone is 1–32 lowercase letters, digits and single hyphens.');
	return zone;
}

/** `yoal nodes enrol` (HA Wave 5; D302): a join token that carries the roles it allows. */
async function enrolCommand(args: ParsedArgs): Promise<void> {
	if (args.positionals.length > 1) throw new UsageError(enrolUsage);
	const raw = args.string('roles');
	const roles = raw === undefined ? [] : [...new Set(raw.split(',').map((role) => role.trim()).filter(Boolean))];
	if (raw !== undefined && (roles.length === 0 || roles.some((role) => !NODE_ROLES.includes(role))))
		throw new UsageError(`--roles must be a comma-separated list of ${NODE_ROLES.join(', ')}.`);
	const zone = parseEnrolZone(args.string('zone'));
	const name = args.string('name') ?? null;
	const client = await authenticatedClient();
	const result = await client.createJoinToken({ ...(name ? { name } : {}), ...(roles.length > 0 ? { roles } : {}) });
	const { out, warning } = formatEnrol(client.baseUrl, result, name, zone);
	if (args.boolean('json')) {
		printJson({ ...result, zone, command: enrolCommandLine(client.baseUrl, name, result.roles, zone) });
		if (warning) console.error(warning);
		return;
	}
	console.log(out);
	if (warning) console.error(`\n${warning}`);
}

const usage = `Usage: yoal nodes <action> [options]

List nodes, set a node's zone or region, and update worker nodes to the control plane's version
(platform admin). Starting, resuming and cancelling a rollout need a dashboard session: an API key
can plan and read, and gets 403 for the rest.

Actions:
  list [--json]                      Every node with its status, zone, region and roles
  set <node> [--zone <zone>] [--region <region>] [--force]
                                     Change a node's zone or region. A zone belongs to exactly one
                                     region; a region other than default needs YOAL_FEATURE_REGIONS.
                                     A region change is refused while the node holds database
                                     members or spread: region copies, or a region promotion is
                                     open; --force overrides that (platform admin, audited)
  enrol [--name <name>] [--zone <zone>] [--roles <role,...>]
                                     A single-use join token, and the node.sh line to run with it
                                     (with --zone and --roles; HA fleets default to ingress,compute,data)
  update <node>                      Install the control plane's release on one node (id or name)
  rollout plan [options]             Show the waves a fleet update would run now
  rollout start [options] [--yes] [--wait]
                                     Show the plan, confirm, start; --wait follows it to the end
  rollout status [id]                The running or paused rollout (or the given one)
  rollout list [--limit <n>]         Recent rollouts, newest first
  rollout resume <id> [--skip-failed] [--wait]
                                     Continue a paused rollout: retry its failed nodes, or leave them
  rollout cancel <id>                Stop further waves; nodes already installing finish on their own

Rollout options (unset ones come from System → Server networking → Node updates):
  --strategy <s>       availability (default: canary, then waves that keep every redundant group up),
                       rolling (--batch nodes at a time) or parallel (every node at once)
  --batch <n>          Nodes per wave for rolling (1-${ROLLOUT_LIMITS.maxBatchSize})
  --drain              Cordon each wave and move what can move off it first
  --canary, --no-canary  Update one node on its own first (default on, except parallel)
  --soak <s>           Seconds each wave must stay healthy before the next (0-${ROLLOUT_LIMITS.maxSoakSeconds})
  --max-failures <n>   Failed nodes allowed before the rollout pauses (default 0)
  --node <node>        Only this node (id or name); repeat for more

Options:
  --yes, -y   Start without asking
  --wait      Follow progress; exit 1 unless every node is updated
  --json      Print the raw response`;

/** Milliseconds between polls while following a rollout. */
const POLL_MS = 3_000;

export async function nodesCommand(argv: string[]): Promise<void> {
	const args = parseArgs(argv, flags);
	if (args.boolean('help') || args.positionals.length === 0) {
		console.log(usage);
		return;
	}
	const action = requirePositional(args, 0, 'action');
	if (action === 'enrol' || action === 'enroll') return enrolCommand(args);
	const client = await authenticatedClient();
	if (action === 'list' || action === 'ls') return listNodes(client, args);
	if (action === 'set') return setNode(client, args);
	if (action === 'update') return updateOne(client, args);
	if (action === 'rollout' || action === 'rollouts') return rollout(client, args);
	throw new UsageError(`Unknown nodes action "${action}".\n\n${usage}`);
}

async function listNodes(client: ApiClient, args: ParsedArgs): Promise<void> {
	const { nodes, raw } = await client.listNodes();
	if (args.boolean('json')) return printJson(raw);
	if (nodes.length === 0) {
		console.log('No nodes.');
		return;
	}
	console.log(
		renderTable(
			['NODE', 'STATUS', 'ZONE', 'REGION', 'ROLES', 'AGENT'],
			nodes.map((node) => [node.name, node.status ?? '-', node.zone ?? '-', node.region ?? 'default', (node.roles ?? []).join(', '), node.agentVersion ?? '-']),
		),
	);
}

/** `yoal nodes set <node> --zone <z> --region <r>` (HA-PLAN H26). */
async function setNode(client: ApiClient, args: ParsedArgs): Promise<void> {
	const ref = requirePositional(args, 1, 'node');
	const zone = args.string('zone');
	const region = args.string('region');
	if (zone === undefined && region === undefined) throw new UsageError('Pass --zone, --region or both.');
	const { nodes } = await client.listNodes();
	const node = resolveNode(nodes, ref);
	const { node: updated, raw } = await client.updateNodeSettings(
		node.id,
		{
			...(zone !== undefined ? { zone } : {}),
			...(region !== undefined ? { region } : {}),
		},
		{ force: args.boolean('force') },
	);
	if (args.boolean('json')) return printJson(raw);
	for (const warning of updated.warnings ?? []) console.error(`Warning: ${warning}`);
	console.log(`${updated.name ?? node.name}: zone ${updated.zone ?? zone ?? '-'}, region ${updated.region ?? region ?? 'default'}.`);
}

async function updateOne(client: ApiClient, args: ParsedArgs): Promise<void> {
	const ref = requirePositional(args, 1, 'node');
	const { nodes } = await client.listNodes();
	const node = resolveNode(nodes, ref);
	const { node: updated, raw } = await client.requestNodeUpdate(node.id);
	if (args.boolean('json')) return printJson(raw);
	console.log(
		`${updated.name ?? node.name} will install ${updated.update?.version ?? 'the new release'} on its next check. Its agent restarts when it is done.`,
	);
}

async function rollout(client: ApiClient, args: ParsedArgs): Promise<void> {
	const sub = args.positionals[1] ?? 'status';
	const json = args.boolean('json');

	if (sub === 'plan') {
		const input = await rolloutInput(client, args);
		const { plan, raw } = await client.planNodeRollout(input);
		if (json) return printJson(raw);
		console.log(formatRolloutPlan(plan));
		return;
	}

	if (sub === 'start') {
		const input = await rolloutInput(client, args);
		const { plan, raw: planRaw } = await client.planNodeRollout(input);
		if (!json) console.log(`${formatRolloutPlan(plan)}\n`);
		if (plan.waves.length === 0)
			throw new CliError(`No node can be updated to ${plan.targetVersion} now.`, { code: 'nothing_to_do', details: planRaw });
		const count = plan.waves.reduce((sum, wave) => sum + wave.nodes.length, 0);
		const confirmed = await confirmOrRefuse(`Update ${count} node${count === 1 ? '' : 's'} to ${plan.targetVersion}? [y/N] `, {
			yes: args.boolean('yes'),
			refusal: 'Refusing to start a fleet update without confirmation.',
		});
		if (!confirmed) {
			console.error('Nothing started.');
			process.exitCode = 1;
			return;
		}
		const { rollout: started, raw } = await client.startNodeRollout(input);
		if (args.boolean('wait')) return finish(client, started, json);
		if (json) return printJson(raw);
		console.log(`Started rollout ${started.id}. Follow it with \`yoal nodes rollout status\` or on the Servers page.`);
		return;
	}

	if (sub === 'status') {
		const id = args.positionals[2];
		if (id) {
			const { rollout: view, raw } = await client.getNodeRollout(id);
			if (json) return printJson(raw);
			console.log(formatRollout(view));
			return;
		}
		const { active, rollouts } = await client.listNodeRollouts(1);
		if (json) return printJson(active);
		if (active) {
			console.log(formatRollout(active));
			return;
		}
		console.log('No fleet update is running.');
		if (rollouts[0]) console.log(`\nThe last one:\n${formatRollout(rollouts[0])}`);
		return;
	}

	if (sub === 'list') {
		const limit = wholeFlag(args.string('limit'), 'limit', 1, 100);
		const { rollouts, raw } = await client.listNodeRollouts(limit);
		if (json) return printJson(raw);
		console.log(formatRolloutList(rollouts));
		return;
	}

	if (sub === 'resume') {
		const id = requirePositional(args, 2, 'rollout id');
		const retryFailed = !args.boolean('skip-failed');
		const { rollout: view, raw } = await client.resumeNodeRollout(id, { retryFailed });
		if (args.boolean('wait')) return finish(client, view, json);
		if (json) return printJson(raw);
		console.log(
			retryFailed
				? `Rollout ${view.id} resumed: its failed nodes are tried again first.`
				: `Rollout ${view.id} resumed: its failed nodes are left as they are.`,
		);
		return;
	}

	if (sub === 'cancel') {
		const id = requirePositional(args, 2, 'rollout id');
		const { rollout: view, raw } = await client.cancelNodeRollout(id);
		if (json) return printJson(raw);
		console.log(
			`Rollout ${view.id} ${view.status}. No further waves start; a node already installing finishes on its own.`,
		);
		return;
	}

	throw new UsageError(`Unknown rollout action "${sub}".\n\n${usage}`);
}

/**
 * The request body from the flags. Unset options take the `updates` defaults from the cluster
 * configuration when it is readable, so the CLI starts what the dashboard dialog would.
 */
async function rolloutInput(client: ApiClient, args: ParsedArgs): Promise<RolloutCreateInput> {
	const strategy = args.string('strategy');
	if (strategy !== undefined && !ROLLOUT_STRATEGIES.includes(strategy as RolloutStrategy))
		throw new UsageError(`--strategy is one of ${ROLLOUT_STRATEGIES.join(', ')}.`);
	const given: RolloutCreateInput = {};
	if (strategy) given.strategy = strategy as RolloutStrategy;
	const batchSize = wholeFlag(args.string('batch'), 'batch', 1, ROLLOUT_LIMITS.maxBatchSize);
	if (batchSize !== undefined) given.batchSize = batchSize;
	const soakSeconds = wholeFlag(args.string('soak'), 'soak', 0, ROLLOUT_LIMITS.maxSoakSeconds);
	if (soakSeconds !== undefined) given.soakSeconds = soakSeconds;
	const maxFailures = wholeFlag(args.string('max-failures'), 'max-failures', 0, ROLLOUT_LIMITS.maxFailures);
	if (maxFailures !== undefined) given.maxFailures = maxFailures;
	if (args.has('drain')) given.drain = args.boolean('drain');
	if (args.has('canary')) given.canary = args.boolean('canary');
	if (batchSize !== undefined && strategy !== undefined && strategy !== 'rolling')
		throw new UsageError('--batch only applies to --strategy rolling.');

	const refs = args.strings('node');
	if (refs.length > 0) {
		const { nodes } = await client.listNodes();
		given.nodeIds = [...new Set(refs.map((ref) => resolveNode(nodes, ref).id))];
	}

	const defaults = await client.getRolloutDefaults().catch(() => null);
	const input: RolloutCreateInput = {};
	for (const key of ['strategy', 'batchSize', 'canary', 'drain', 'soakSeconds', 'maxFailures'] as const) {
		const value = given[key] ?? defaults?.[key];
		if (value !== undefined) (input as Record<string, unknown>)[key] = value;
	}
	if (given.nodeIds) input.nodeIds = given.nodeIds;
	return input;
}

async function finish(client: ApiClient, view: RolloutView, json: boolean): Promise<void> {
	const last = await followRollout(client, view, { log: json ? () => undefined : (line) => console.log(line) });
	if (json) printJson(last);
	else {
		console.log('');
		console.log(formatRollout(last));
	}
	process.exitCode = rolloutExitCode(last);
}

/**
 * Poll a rollout until it stops running (finished, or paused for an operator), printing each
 * wave, node and phase change once. Returns the last view.
 */
export async function followRollout(
	client: Pick<ApiClient, 'getNodeRollout'>,
	start: RolloutView,
	options: { log: (line: string) => void; sleep?: (ms: number) => Promise<void>; intervalMs?: number },
): Promise<RolloutView> {
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	let previous: RolloutView | null = null;
	let current = start;
	for (;;) {
		for (const line of rolloutChanges(previous, current)) options.log(line);
		if (current.status !== 'running') return current;
		previous = current;
		await sleep(options.intervalMs ?? POLL_MS);
		current = (await client.getNodeRollout(start.id)).rollout;
	}
}
