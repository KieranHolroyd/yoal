import { parseArgs, rejectExtraPositionals, requirePositional, type FlagSpec, type ParsedArgs } from '../args.ts';
import type { ApiClient, SecretView } from '../api.ts';
import { UsageError } from '../errors.ts';
import { formatTime, printJson, renderTable } from '../output.ts';
import { promptText, readAllStdin } from '../prompt.ts';
import { readSecretFromStdin, stripOneNewline, warnSecretArgument } from '../secret-input.ts';
import { authenticatedClient } from './common.ts';
import { confirmOrRefuse } from './run-operation.ts';

/**
 * App secrets from the terminal (D333): the values a project's workloads and functions read as
 * environment variables, the same ones the dashboard's Variables & secrets tab sets. `yoal secret`
 * without `--project` or `--org` keeps meaning pipeline repository secrets; with either flag it
 * means these, so the two never collide.
 */

export const appSecretUsage = `Usage: yoal secret <command> --project <slug> [options]
       yoal secret <command> --org [options]

App secrets: values your apps and functions read as environment variables (the dashboard's
Variables & secrets tab). Without --project or --org, \`yoal secret\` manages pipeline
repository secrets instead (\`yoal secret --help\`).

Commands:
  list                         Names, type, version and scope (values are never shown)
  set <NAME>                   Create a secret or store a new version of it
  rm <NAME>                    Delete it (every version in that scope)

Scope (one is required):
  -p, --project <slug>         A project's own secrets
      --org                    Organisation-wide secrets (any project can bind them)

Set options:
      --value-stdin            Read the value from stdin (one trailing newline is dropped)
      --value <value>          The value as an argument; it lands in shell history
      --type <secret|env>      secret (default) is masked in logs; env is plain configuration
  With neither --value flag, a piped stdin is read, and at a terminal the value is asked for
  with hidden input.

Options:
  -y, --yes                    rm: don't ask for confirmation
      --json                   JSON output
  -h, --help                   Show this help

Names are UPPER_SNAKE_CASE. A project secret shadows an organisation secret with the same name.
Running workloads restart with the new value; a function picks it up on its next deploy.

Examples:
  echo "$STRIPE_KEY" | yoal secret set STRIPE_KEY --project shop --value-stdin
  yoal secret set LOG_LEVEL --project shop --type env --value debug
  yoal secret list --project shop
  yoal secret rm STRIPE_KEY --project shop --yes`;

const flags: FlagSpec = {
	project: { type: 'string', short: 'p' },
	org: { type: 'boolean' },
	value: { type: 'string' },
	'value-stdin': { type: 'boolean' },
	type: { type: 'string' },
	yes: { type: 'boolean', short: 'y' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

/** True when argv selects app secrets: `--project`/`-p`/`--org` before any `--`. */
export function isAppSecretInvocation(argv: string[]): boolean {
	for (const arg of argv) {
		if (arg === '--') return false;
		if (arg === '--project' || arg === '-p' || arg === '--org' || arg.startsWith('--project=')) return true;
	}
	return false;
}

export async function appSecretCommand(argv: string[]): Promise<void> {
	const [first, ...rest] = argv;
	if (!first || first === 'help' || first === '--help' || first === '-h') {
		console.log(appSecretUsage);
		return;
	}
	// `yoal secret --project shop` with no command lists.
	const command = first.startsWith('-') ? 'list' : first;
	const commandArgv = first.startsWith('-') ? argv : rest;
	const handler = handlers[command];
	if (!handler) throw new UsageError(`Unknown secret command "${command}".\n\n${appSecretUsage}`);
	await handler(commandArgv);
}

const handlers: Record<string, (argv: string[]) => Promise<void>> = {
	list: listAppSecrets,
	ls: listAppSecrets,
	set: setAppSecret,
	rm: removeAppSecret,
	remove: removeAppSecret,
	delete: removeAppSecret,
};

function parse(argv: string[]): ParsedArgs | null {
	const args = parseArgs(argv, flags);
	if (args.boolean('help')) {
		console.log(appSecretUsage);
		return null;
	}
	return args;
}

interface Scope {
	projectId: string | null;
	label: string;
}

async function resolveScope(client: ApiClient, args: ParsedArgs): Promise<Scope> {
	const project = args.string('project');
	const org = args.boolean('org');
	if (project && org) throw new UsageError('Use --project or --org, not both.');
	if (org) return { projectId: null, label: 'the organisation' };
	if (!project) throw new UsageError('Name the scope: --project <slug> or --org.');
	const { project: view } = await client.getProject(project);
	if (!view.id) throw new UsageError(`Project "${project}" has no id in the platform's answer.`);
	return { projectId: view.id, label: project };
}

/** The newest live version of each name in one scope, sorted by name. */
export function latestInScope(secrets: SecretView[], projectId: string | null): SecretView[] {
	const latest = new Map<string, SecretView>();
	for (const secret of secrets) {
		if ((secret.projectId ?? null) !== projectId) continue;
		const current = latest.get(secret.name);
		if (!current || (secret.version ?? 0) > (current.version ?? 0)) latest.set(secret.name, secret);
	}
	return [...latest.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function appSecretTable(secrets: SecretView[]): string {
	return renderTable(
		['NAME', 'TYPE', 'VERSION', 'UPDATED'],
		secrets.map((secret) => [secret.name, secret.type ?? 'secret', String(secret.version ?? '-'), formatTime(secret.createdAt)]),
	);
}

async function listAppSecrets(argv: string[]): Promise<void> {
	const args = parse(argv);
	if (!args) return;
	rejectExtraPositionals(args, 0, 'Usage: yoal secret list --project <slug> | --org [--json]');
	const client = await authenticatedClient();
	const scope = await resolveScope(client, args);
	const { secrets } = await client.listSecrets({ projectId: scope.projectId });
	const latest = latestInScope(secrets, scope.projectId);
	if (args.boolean('json')) return printJson({ secrets: latest });
	if (latest.length === 0) {
		const flag = scope.projectId === null ? '--org' : `--project ${scope.label}`;
		console.log(`No secrets in ${scope.label}. Set one with: yoal secret set NAME ${flag} --value-stdin`);
		return;
	}
	console.log(appSecretTable(latest));
}

const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

/** `--value-stdin`, else `--value` (warned at a terminal), else piped stdin, else a hidden prompt. */
async function readValue(args: ParsedArgs, name: string): Promise<string> {
	const flag = args.string('value');
	const fromStdin = args.boolean('value-stdin');
	if (flag !== undefined && fromStdin) throw new UsageError('Use --value or --value-stdin, not both.');
	if (fromStdin) return readSecretFromStdin('Value');
	if (flag !== undefined) {
		warnSecretArgument('--value', '--value-stdin');
		return flag;
	}
	if (!process.stdin.isTTY) return stripOneNewline(await readAllStdin());
	return promptText(`Value for ${name}: `, { secret: true });
}

async function setAppSecret(argv: string[]): Promise<void> {
	const args = parse(argv);
	if (!args) return;
	const line = 'Usage: yoal secret set <NAME> --project <slug> | --org [--value-stdin] [--type secret|env]';
	rejectExtraPositionals(args, 1, line);
	const name = requirePositional(args, 0, `secret name. ${line}`);
	if (!SECRET_NAME.test(name)) throw new UsageError(`Secret names are UPPER_SNAKE_CASE (got "${name}").`);
	const type = args.string('type');
	if (type !== undefined && type !== 'secret' && type !== 'env') throw new UsageError('--type must be secret or env.');
	const client = await authenticatedClient();
	const scope = await resolveScope(client, args);
	const value = await readValue(args, name);
	if (value === '') throw new UsageError('The value is empty.');
	const { secret, raw } = await client.setAppSecret({
		name,
		value,
		projectId: scope.projectId,
		...(type ? { type } : {}),
	});
	if (args.boolean('json')) return printJson(raw);
	const version = secret.version ? ` (version ${secret.version})` : '';
	console.log(`Set ${secret.type === 'env' ? 'variable' : 'secret'} ${name} in ${scope.label}${version}.`);
	console.log('Running workloads restart with it; a function picks it up on its next deploy.');
}

async function removeAppSecret(argv: string[]): Promise<void> {
	const args = parse(argv);
	if (!args) return;
	const line = 'Usage: yoal secret rm <NAME> --project <slug> | --org [--yes]';
	rejectExtraPositionals(args, 1, line);
	const name = requirePositional(args, 0, `secret name. ${line}`);
	const client = await authenticatedClient();
	const scope = await resolveScope(client, args);
	const { secrets } = await client.listSecrets({ projectId: scope.projectId });
	const versions = secrets.filter(
		(secret) => secret.name === name && (secret.projectId ?? null) === scope.projectId && secret.id,
	);
	if (versions.length === 0) throw new UsageError(`No secret ${name} in ${scope.label}.`);
	const confirmed = await confirmOrRefuse(
		`Delete ${name} from ${scope.label}? Workloads that read it restart without it. [y/N] `,
		{ yes: args.boolean('yes'), refusal: 'Confirmation required to delete a secret. Re-run with --yes.' },
	);
	if (!confirmed) {
		console.error('Cancelled.');
		process.exitCode = 1;
		return;
	}
	// Every version goes: deleting only the newest would bring the previous one back into use.
	for (const version of versions) await client.deleteAppSecret(version.id!);
	if (args.boolean('json')) return printJson({ ok: true, name, deletedVersions: versions.length });
	console.log(`Deleted ${name} from ${scope.label}.`);
}
