import { parseArgs, type FlagSpec } from '../args.ts';
import { UsageError } from '../errors.ts';
import { formatChecks, formatFleetDoctor } from '../ha-checks.ts';
import { printJson } from '../output.ts';
import { authenticatedClient } from './common.ts';

const flags: FlagSpec = {
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

export const doctorUsage = `Usage: yoal doctor [--json]

Check the whole fleet (platform operator or admin): every node's heartbeat, the HA checks for the
running profile, drains, Yoal and node updates, each node's Caddy (config validated, last reload,
groups), certificate expiry and orders, backup freshness, disk pressure and the overlay mesh. Each
problem comes with the exact fix and the dashboard page that fixes it. Changes nothing.

Exit status 1 when anything fails, so it can run from cron or CI. Against a control plane older
than the fleet doctor it prints the HA doctor instead.

Options:
  --json   Print the raw report`;

/** `yoal doctor` (D440; HA-PLAN H27, W14 before it). */
export async function doctorCommand(argv: string[]): Promise<void> {
	const args = parseArgs(argv, flags);
	if (args.boolean('help')) {
		console.log(doctorUsage);
		return;
	}
	if (args.positionals.length > 0) throw new UsageError(doctorUsage);
	const client = await authenticatedClient();
	const fleet = await client.getFleetDoctor();
	if (fleet) {
		if (args.boolean('json')) printJson(fleet.raw);
		else console.log(formatFleetDoctor(fleet.report, { origin: client.origin }));
		if (!fleet.report.ok) process.exitCode = 1;
		return;
	}
	const { report, raw } = await client.getHaDoctor();
	if (args.boolean('json')) printJson(raw);
	else console.log(formatChecks(report));
	if (!report.ok) process.exitCode = 1;
}
