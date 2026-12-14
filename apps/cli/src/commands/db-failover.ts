import type { DatabaseFailoverDrill } from '../databases.ts';
import { parseArgs, rejectExtraPositionals, requirePositional, type FlagSpec } from '../args.ts';
import { UsageError } from '../errors.ts';
import { printJson, renderTable } from '../output.ts';
import { authenticatedClient } from './common.ts';
import { confirmOrRefuse } from './run-operation.ts';

/**
 * Automatic database failover (HA-PLAN W11, docs/build-plan/W11-SPEC.md §3/§12).
 *
 * `arm` is a destructive policy change: it makes a replica able to promote itself. Every gate is
 * the server's, and the CLI shows each refusal verbatim. `disarm` is immediate and never fences a
 * healthy primary. `drill` is the same promotion path with a measured time to writable, and it
 * measures acknowledged-commit loss with a probe series on the disposable database (D306).
 */

export const failoverUsage = `Usage:
  yoal db failover <name>                     Show the policy, evidence and every refusal
  yoal db failover <name> --arm               Arm automatic failover (asks; --yes to skip)
      --accept-data-loss                      Async only: accept that a promotion may lose commits
      --drill-id <id>                         Arm on this passed drill (default: the latest)
  yoal db failover <name> --disarm            Turn automatic failover off now (no confirmation); it
                                              also clears --accept-data-loss, so arm with it again
  yoal db failover <name> --drill --target <disposable>
                                                Run a measured drill on a disposable database
      --note <text>                           Record a note with the drill
      --json                                  JSON output
  -h, --help                                  Show this help

\`auto\` needs DB_AUTO_PROMOTE with at least three data nodes in two zones, a db-member agent on
every member, a replica on another online node, no open switchover or sync change, and a passed
drill within 30 days that measured a time to writable within 30 s and proved the arbiter. A sync
drill must also measure 0 lost commits: the drill writes a probe series to the disposable database
before the promotion and counts it on the new primary. An async database needs --accept-data-loss.`;

/** Where a drill is and what its commit probe measured (D306), from its evidence. */
export function drillCommitSummary(drill: Pick<DatabaseFailoverDrill, 'status' | 'lostCommits' | 'evidence'>): string {
	const evidence = drill.evidence as {
		phase?: string;
		acknowledgedCommits?: number | null;
		countedCommits?: number | null;
		probe?: { skipped?: string };
	};
	const acknowledged = typeof evidence.acknowledgedCommits === 'number' ? evidence.acknowledgedCommits : null;
	const counted = typeof evidence.countedCommits === 'number' ? evidence.countedCommits : null;
	if (evidence.probe?.skipped) return 'not measured (an agent predates drill probes)';
	if (drill.status === 'running') {
		if (evidence.phase === 'probing') return 'probing the primary…';
		if (evidence.phase === 'promoting') return `${acknowledged ?? '?'} acknowledged; promoting…`;
		if (evidence.phase === 'counting') return `${acknowledged ?? '?'} acknowledged; counting on the new primary…`;
	}
	if (acknowledged === null) return 'not measured';
	if (counted === null || drill.lostCommits === null) return `${acknowledged} acknowledged, not counted (unmeasured)`;
	return `${acknowledged} acknowledged, ${counted} counted, ${drill.lostCommits} lost`;
}

const flags: FlagSpec = {
	json: { type: 'boolean' },
	arm: { type: 'boolean' },
	disarm: { type: 'boolean' },
	drill: { type: 'boolean' },
	'accept-data-loss': { type: 'boolean' },
	'drill-id': { type: 'string' },
	target: { type: 'string' },
	note: { type: 'string' },
	yes: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

export async function failoverCommand(argv: string[]): Promise<void> {
	const args = parseArgs(argv, flags);
	if (args.boolean('help')) {
		console.log(failoverUsage);
		return;
	}
	rejectExtraPositionals(args, 1, `Usage: yoal db failover <name> [--arm|--disarm|--drill]`);
	const name = requirePositional(args, 0, `database name.\n\n${failoverUsage}`);
	const verbs = [args.boolean('arm'), args.boolean('disarm'), args.boolean('drill')].filter(Boolean).length;
	if (verbs > 1) throw new UsageError('Choose one of --arm, --disarm or --drill.');
	const client = await authenticatedClient();
	if (args.boolean('disarm')) {
		const { failover } = await client.disarmDatabaseFailover(name);
		if (args.boolean('json')) return printJson(failover);
		console.log(`Automatic failover is off for "${name}". The primary keeps serving; nothing was fenced.`);
		return;
	}
	if (args.boolean('drill')) {
		const target = args.string('target');
		if (!target) throw new UsageError('A drill needs a disposable target: pass --target <database> (never the production database).');
		const note = args.string('note');
		const { drill } = await client.drillDatabaseFailover(name, target, note);
		if (args.boolean('json')) return printJson(drill);
		console.log(`Drill ${drill.id} started: generation ${drill.generation}, ${drill.fromNodeId ?? '?'} → ${drill.toNodeId ?? '?'}.`);
		console.log(`Commits: ${drillCommitSummary(drill)}`);
		console.log(
			'It writes a probe series to the disposable database, promotes, then counts the probe on the new primary; check `yoal db failover` for the time to writable and lost commits.',
		);
		return;
	}
	if (!args.boolean('arm')) {
		const { failover, raw } = await client.databaseFailover(name);
		if (args.boolean('json')) return printJson(raw);
		const rows: Array<[string, string]> = [
			['mode', failover.failoverMode],
			['active', failover.active ? 'yes' : 'no'],
			['controller enabled', failover.controllerEnabled ? 'yes' : 'no'],
			['controller handler', failover.controllerInstalled ? 'installed' : 'not installed'],
			['member self-fencing', failover.selfFencing ? 'advertised' : 'missing'],
			['accept data loss', failover.acceptDataLoss ? 'yes' : 'no'],
			['armed at', failover.autoArmedAt ?? '—'],
			['last drill', failover.lastDrill ? `${failover.lastDrill.status} (${failover.lastDrill.timeToWritableMs ?? '?'} ms)` : '—'],
			['last drill commits', failover.lastDrill ? drillCommitSummary(failover.lastDrill) : '—'],
			['last passed drill', failover.lastFailoverDrillAt ?? '—'],
		];
		console.log(renderTable(['FIELD', 'VALUE'], rows));
		if (failover.refusals.length > 0) {
			console.log('\nRefusals:');
			for (const refusal of failover.refusals) console.log(`  - ${refusal.message}`);
		}
		return;
	}
	const acceptDataLoss = args.boolean('accept-data-loss');
	const confirmed = await confirmOrRefuse(
		`Arm automatic failover for "${name}"? A replica will be able to promote itself when the primary's lease expires. ` +
			`${acceptDataLoss ? 'It may lose recent commits (async). ' : ''}Type ${name} to confirm: `,
		{
			yes: args.boolean('yes'),
			accept: (answer) => answer === name,
			refusal: `Not confirmed: stdin is not a terminal, so there's no one to ask before arming automatic failover for ${name}.`,
		},
	);
	if (!confirmed) {
		console.error('Cancelled. Nothing was changed.');
		process.exitCode = 1;
		return;
	}
	const drillId = args.string('drill-id');
	const { failover } = await client.armDatabaseFailover(name, {
		acceptDataLoss,
		...(drillId ? { drillId } : {}),
	});
	if (args.boolean('json')) return printJson(failover);
	console.log(`Automatic failover is armed for "${name}" (generation evidence recorded at ${failover.autoArmedAt}).`);
}
