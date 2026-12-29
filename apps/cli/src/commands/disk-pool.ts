import { parseArgs, rejectExtraPositionals, requirePositional, type FlagSpec } from '../args.ts';
import {
	findPool,
	membersInput,
	moveSummary,
	parseExternalWitness,
	parseMemberSpec,
	poolDetails,
	poolTable,
	resolveDisks,
	resolveNode,
	type PoolMemberInput,
	type PoolOverview,
} from '../disk-pools.ts';
import { UsageError } from '../errors.ts';
import { printJson } from '../output.ts';
import { authenticatedClient } from './common.ts';
import { confirmOrRefuse } from './run-operation.ts';

/**
 * Disk pools (docs/POOLFS.md §7): disks on one or more nodes joined into one `yoal-pool`
 * filesystem. Platform operators only, and only while "Disk pools" is on in System → Environment → Switches.
 * A thin client: every rule is checked by the server.
 */

const usage = `Usage: yoal disk-pool <command> [options]

Commands:
  list                              Pools with their state and members (the default)
  show <pool>                       Members, disks (fill, draining), replication, the witness, failover
  create <name> --primary <spec>    Join disks into a pool (add --replica and a witness for failover)
  add-disk <pool> <node> <disk…>    Add disks of a member to the pool
  remove-disk <pool> <node> <disk…> Drain disks out of the pool: their files move to the member's
                                    other disks first, then they leave (\`show\` reports progress)
  witness <pool>                    Print the install script for the external witness (shows the pool token)
  witness <pool> --set <name@ip>    Use a machine outside Yoal (a Raspberry Pi) as the witness
  witness <pool> --remove           Drop the external witness
  bench <pool> [--net <from> <to>]  Speed test: through the pool's mount, or between two members
  follow <pool>                     After a failover: move the pool's disk and its apps to the
                                    member that holds the lease (automatic when failover is on)
  upgrade <pool>                    Move to this control plane's yoal-pool (remounts each member)
  delete <pool>                     Stop the pool on every member; files stay on the disks

Create options:
      --primary <node:disk,…>       The node that writes, and its disks (required)
      --replica <node:disk,…[:sync|async][:private|overlay]>
                                    A full copy on another node; repeat for more. sync needs a
                                    private network shared with the primary
      --witness <node>              A Yoal node that only votes (breaks ties between two members)
      --external-witness <name@ip>  A machine outside Yoal that only votes (see \`witness\`)
      --network private|overlay     The primary's network (default overlay)
      --tier fast|bulk              What the pool counts as for placement (default fast)
      --min-free-gb <n>             Keep this much free on each disk (default 10)

Options:
  -y, --yes                         Don't ask for confirmation (required when stdin isn't a terminal)
      --json                        JSON output
  -h, --help                        Show this help

Examples:
  yoal disk-pool create media --primary nas:nvme0,hdd1,hdd2
  yoal disk-pool create db --primary nas:nvme0 --replica edge:ssd0:sync:private --external-witness pi@192.168.1.9
  yoal disk-pool remove-disk media nas hdd2
  yoal disk-pool witness db > witness.sh   # run it on the Pi as root`;

const baseFlags: FlagSpec = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
const confirmFlags: FlagSpec = { ...baseFlags, yes: { type: 'boolean', short: 'y' } };
const createFlags: FlagSpec = {
	...baseFlags,
	primary: { type: 'string' },
	replica: { type: 'string', multiple: true },
	witness: { type: 'string' },
	'external-witness': { type: 'string' },
	network: { type: 'string' },
	tier: { type: 'string' },
	'min-free-gb': { type: 'string' },
};
const witnessFlags: FlagSpec = { ...confirmFlags, set: { type: 'string' }, remove: { type: 'boolean' } };
const benchFlags: FlagSpec = { ...baseFlags, net: { type: 'boolean' } };

const subcommands: Record<string, (argv: string[]) => Promise<void>> = {
	list: listPools,
	ls: listPools,
	show: showPool,
	info: showPool,
	create: createPool,
	'add-disk': addDisk,
	'remove-disk': removeDisk,
	witness: witnessCommand,
	bench: benchPool,
	follow: followPool,
	upgrade: upgradePool,
	delete: deletePool,
	rm: deletePool,
};

export async function diskPoolCommand(argv: string[]): Promise<void> {
	const first = argv[0];
	if (first && !first.startsWith('-')) {
		const handler = subcommands[first];
		if (!handler) throw new UsageError(`Unknown disk-pool command "${first}".\n\n${usage}`);
		await handler(argv.slice(1));
		return;
	}
	await listPools(argv);
}

function parse(argv: string[], spec: FlagSpec, line: string, positionals: number) {
	const args = parseArgs(argv, spec);
	if (args.boolean('help')) {
		console.log(usage);
		return null;
	}
	if (positionals >= 0) rejectExtraPositionals(args, positionals, line);
	return args;
}

async function overview(): Promise<{ client: Awaited<ReturnType<typeof authenticatedClient>>; overview: PoolOverview }> {
	const client = await authenticatedClient();
	const { overview } = await client.diskPools();
	if (!overview.enabled)
		throw new UsageError('Disk pools are off on this install. A platform owner can turn on "Disk pools" in System → Environment → Switches.');
	return { client, overview };
}

async function listPools(argv: string[]): Promise<void> {
	const args = parse(argv, baseFlags, 'Usage: yoal disk-pool list [--json]', 0);
	if (!args) return;
	const client = await authenticatedClient();
	const { overview, raw } = await client.diskPools();
	if (args.boolean('json')) return printJson(raw);
	if (!overview.enabled) {
		console.log('Disk pools are off on this install (System → Environment → Switches → "Disk pools").');
		return;
	}
	if (overview.pools.length === 0) {
		console.log('No disk pools yet. Create one with `yoal disk-pool create <name> --primary <node>:<disk>,…`.');
		return;
	}
	console.log(poolTable(overview.pools));
}

async function showPool(argv: string[]): Promise<void> {
	const line = 'Usage: yoal disk-pool show <pool> [--json]';
	const args = parse(argv, baseFlags, line, 1);
	if (!args) return;
	const { overview: all } = await overview();
	const pool = findPool(all, requirePositional(args, 0, `pool.\n\n${line}`));
	if (args.boolean('json')) return printJson(pool);
	console.log(poolDetails(pool));
}

async function createPool(argv: string[]): Promise<void> {
	const line = 'Usage: yoal disk-pool create <name> --primary <node:disk,…> [--replica …] [--witness <node> | --external-witness <name@ip>]';
	const args = parse(argv, createFlags, line, 1);
	if (!args) return;
	const name = requirePositional(args, 0, `pool name.\n\n${line}`);
	const primary = args.string('primary');
	if (!primary) throw new UsageError(`Name the primary and its disks: --primary <node>:<disk>,….\n\n${line}`);
	if (args.string('witness') && args.string('external-witness')) throw new UsageError('Pick one of --witness and --external-witness.');
	const { client, overview: all } = await overview();
	const members: PoolMemberInput[] = [];
	const add = (spec: string, role: 'primary' | 'replica' | 'witness') => {
		const parsed = parseMemberSpec(spec, role);
		const node = resolveNode(all, parsed.node);
		members.push({
			nodeId: node.id,
			role,
			...(parsed.mode ? { mode: parsed.mode } : {}),
			...(parsed.network ? { network: parsed.network } : {}),
			diskIds: resolveDisks(all, node.id, parsed.disks),
		});
	};
	add(primary, 'primary');
	const network = args.string('network');
	if (network) {
		if (network !== 'private' && network !== 'overlay') throw new UsageError('--network is private or overlay.');
		members[0]!.network = network;
	}
	for (const spec of args.strings('replica')) add(spec, 'replica');
	const witness = args.string('witness');
	if (witness) add(witness, 'witness');
	const input: Record<string, unknown> = { name, members };
	const external = args.string('external-witness');
	if (external) input.externalWitness = parseExternalWitness(external);
	const tier = args.string('tier');
	if (tier) {
		if (tier !== 'fast' && tier !== 'bulk') throw new UsageError('--tier is fast or bulk.');
		input.tier = tier;
	}
	const minFree = args.string('min-free-gb');
	if (minFree !== undefined) {
		const value = Number(minFree);
		if (!Number.isInteger(value) || value < 0) throw new UsageError('--min-free-gb is a whole number of GiB.');
		input.minFreeGb = value;
	}
	const { pool, raw } = await client.createDiskPool(input);
	if (args.boolean('json')) return printJson(raw);
	console.log(`Created disk pool ${pool.name} (${pool.id}). Each member starts it within a minute; it mounts at ${pool.mountPath}.`);
	if (pool.externalWitness) console.log(`Set up the witness: yoal disk-pool witness ${pool.name} > witness.sh, then run it on ${pool.externalWitness.host} as root.`);
	console.log(`Watch it: yoal disk-pool show ${pool.name}`);
}

async function changeDisks(argv: string[], mode: 'add' | 'remove'): Promise<void> {
	const line = `Usage: yoal disk-pool ${mode}-disk <pool> <node> <disk…>`;
	const args = parse(argv, mode === 'remove' ? confirmFlags : baseFlags, line, -1);
	if (!args) return;
	const poolRef = requirePositional(args, 0, `pool.\n\n${line}`);
	const nodeRef = requirePositional(args, 1, `node.\n\n${line}`);
	const diskRefs = args.positionals.slice(2);
	if (diskRefs.length === 0) throw new UsageError(`Name at least one disk.\n\n${line}`);
	const { client, overview: all } = await overview();
	const pool = findPool(all, poolRef);
	const node = resolveNode(all, nodeRef);
	const members = membersInput(pool);
	const member = members.find((item) => item.nodeId === node.id);
	if (!member) throw new UsageError(`${node.name} is not a member of ${pool.name}.`);
	const ids = resolveDisks(all, node.id, diskRefs, pool);
	if (mode === 'add') member.diskIds = [...new Set([...member.diskIds, ...ids])];
	else {
		const missing = ids.filter((id) => !member.diskIds.includes(id));
		if (missing.length === ids.length) throw new UsageError(`Those disks are not active in ${pool.name} on ${node.name} (already draining?).`);
		member.diskIds = member.diskIds.filter((id) => !ids.includes(id));
		const confirmed = await confirmOrRefuse(
			`Drain ${diskRefs.join(', ')} out of ${pool.name} on ${node.name}? Their files move to the member's other disks, then they leave the pool. The member's daemon restarts twice (remounting the pool). [y/N] `,
			{
				yes: args.boolean('yes'),
				accept: (answer) => /^y(es)?$/i.test(answer),
				refusal: 'Not confirmed: stdin is not a terminal. Pass --yes.',
			},
		);
		if (!confirmed) return;
	}
	const { pool: updated, raw } = await client.updateDiskPool(pool.id, { members });
	if (args.boolean('json')) return printJson(raw);
	console.log(
		mode === 'add'
			? `Added. ${node.name} restarts ${updated.name} with the new disks within a minute.`
			: `Draining. Follow it with \`yoal disk-pool show ${updated.name}\`; each disk leaves once it is empty.`,
	);
}

function addDisk(argv: string[]): Promise<void> {
	return changeDisks(argv, 'add');
}

function removeDisk(argv: string[]): Promise<void> {
	return changeDisks(argv, 'remove');
}

async function witnessCommand(argv: string[]): Promise<void> {
	const line = 'Usage: yoal disk-pool witness <pool> [--set <name@ip> | --remove]';
	const args = parse(argv, witnessFlags, line, 1);
	if (!args) return;
	const { client, overview: all } = await overview();
	const pool = findPool(all, requirePositional(args, 0, `pool.\n\n${line}`));
	const set = args.string('set');
	if (set && args.boolean('remove')) throw new UsageError('Pick one of --set and --remove.');
	if (set || args.boolean('remove')) {
		const { pool: updated, raw } = await client.updateDiskPool(pool.id, { externalWitness: set ? parseExternalWitness(set) : null });
		if (args.boolean('json')) return printJson(raw);
		console.log(
			updated.externalWitness
				? `The members now vote with ${updated.externalWitness.name} at ${updated.externalWitness.address}. Install it: yoal disk-pool witness ${updated.name} > witness.sh`
				: `Removed the external witness of ${updated.name}.`,
		);
		return;
	}
	const { setup, raw } = await client.diskPoolWitness(pool.id);
	if (args.boolean('json')) return printJson(raw);
	if (process.stdout.isTTY)
		process.stderr.write(
			`# Run on the witness machine as root. It carries the pool token: keep it private.\n# It listens on ${setup.listen}; every member must reach that address.\n`,
		);
	process.stdout.write(setup.script);
}

async function benchPool(argv: string[]): Promise<void> {
	const line = 'Usage: yoal disk-pool bench <pool> [--net <from-node> <to-node>]';
	const args = parse(argv, benchFlags, line, -1);
	if (!args) return;
	const { client, overview: all } = await overview();
	const pool = findPool(all, requirePositional(args, 0, `pool.\n\n${line}`));
	if (args.boolean('net')) {
		const from = resolveNode(all, requirePositional(args, 1, `node to measure from.\n\n${line}`));
		const to = resolveNode(all, requirePositional(args, 2, `node to measure to.\n\n${line}`));
		rejectExtraPositionals(args, 3, line);
		await client.benchDiskPool(pool.id, { kind: 'net', fromNodeId: from.id, toNodeId: to.id });
	} else {
		rejectExtraPositionals(args, 1, line);
		await client.benchDiskPool(pool.id, { kind: 'disk' });
	}
	console.log(`Queued. Results appear in \`yoal disk-pool show ${pool.name}\` and System → Disks & shares within a minute or two.`);
}

async function followPool(argv: string[]): Promise<void> {
	const line = 'Usage: yoal disk-pool follow <pool> [--yes]';
	const args = parse(argv, confirmFlags, line, 1);
	if (!args) return;
	const { client, overview: all } = await overview();
	const pool = findPool(all, requirePositional(args, 0, `pool.\n\n${line}`));
	if (!pool.failover) {
		console.log(`${pool.name} already runs on the member that holds its lease; nothing to move.`);
		return;
	}
	const confirmed = await confirmOrRefuse(
		`Move ${pool.name}'s disk and everything stored on it from ${pool.failover.fromNodeName} to ${pool.failover.toNodeName}? Apps on it restart there. [y/N] `,
		{ yes: args.boolean('yes'), accept: (answer) => /^y(es)?$/i.test(answer), refusal: 'Not confirmed: stdin is not a terminal. Pass --yes.' },
	);
	if (!confirmed) return;
	const { report, raw } = await client.followDiskPool(pool.id);
	if (args.boolean('json')) return printJson(raw);
	console.log(moveSummary(report));
}

async function upgradePool(argv: string[]): Promise<void> {
	const line = 'Usage: yoal disk-pool upgrade <pool> [--yes]';
	const args = parse(argv, confirmFlags, line, 1);
	if (!args) return;
	const { client, overview: all } = await overview();
	const pool = findPool(all, requirePositional(args, 0, `pool.\n\n${line}`));
	if (!pool.upgradeTo) {
		console.log(`${pool.name} already runs yoal-pool ${pool.version}.`);
		return;
	}
	const confirmed = await confirmOrRefuse(
		`Move ${pool.name} from yoal-pool ${pool.version} to ${pool.upgradeTo}? Each member remounts the pool. [y/N] `,
		{ yes: args.boolean('yes'), accept: (answer) => /^y(es)?$/i.test(answer), refusal: 'Not confirmed: stdin is not a terminal. Pass --yes.' },
	);
	if (!confirmed) return;
	const { pool: updated, raw } = await client.updateDiskPool(pool.id, { upgrade: true });
	if (args.boolean('json')) return printJson(raw);
	console.log(`${updated.name} moves to yoal-pool ${updated.version}; each member restarts it within a minute.`);
}

async function deletePool(argv: string[]): Promise<void> {
	const line = 'Usage: yoal disk-pool delete <pool> [--yes]';
	const args = parse(argv, confirmFlags, line, 1);
	if (!args) return;
	const { client, overview: all } = await overview();
	const pool = findPool(all, requirePositional(args, 0, `pool.\n\n${line}`));
	const confirmed = await confirmOrRefuse(
		`Delete disk pool ${pool.name}? Every member stops it; the files stay on each disk under yoal/pool/${pool.id}/. [y/N] `,
		{ yes: args.boolean('yes'), accept: (answer) => /^y(es)?$/i.test(answer), refusal: `Not confirmed: stdin is not a terminal. Pass --yes.` },
	);
	if (!confirmed) return;
	const { filesKeptAt, raw } = await client.deleteDiskPool(pool.id);
	if (args.boolean('json')) return printJson(raw);
	console.log(`Deleted ${pool.name}. Its files stay at ${filesKeptAt} on each disk.`);
}
