import { parseArgs, rejectExtraPositionals, requirePositional, type FlagSpec } from '../args.ts';
import { formatAiBytes, formatCatalogueRows, formatModelRows, formatServerRows } from '../ai.ts';
import { UsageError } from '../errors.ts';
import { printJson, renderTable } from '../output.ts';
import { authenticatedClient } from './common.ts';

/** Managed AI models and model servers (docs/AI.md). */

const usage = `Usage: yoal ai <group> <command> [options]

Groups:
  catalogue                                 List platform AI catalogue entries with licences
  models [list|enable <id>]                 List enabled/org models or enable a catalogue entry
  servers [list|create|info|attach|detach|restart|delete]
                                            Manage CPU AI model servers
  keys [list|create|revoke]                 Manage scoped yoal_ai_ gateway keys
  providers [list|add|rm]                   Manage BYOK external provider connections
  aliases [list|set|rm]                     Manage routing aliases with ordered fallback
  usage                                     Show hourly AI gateway token/image/page usage
  gateway [attach|detach] <project>         Attach or detach the AI gateway env vars on a project

Examples:
  yoal ai catalogue
  yoal ai models enable falconsai-nsfw-int8
  yoal ai servers create nsfw-cpu --model nsfw --project my-app
  yoal ai servers list
  yoal ai servers attach my-app nsfw-cpu --prefix YOAL_AI_NSFW
  yoal ai servers restart nsfw-cpu
  yoal ai servers delete nsfw-cpu
`;

const jsonFlag: FlagSpec = {
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const createServerFlags: FlagSpec = {
	model: { type: 'string', short: 'm' },
	memory: { type: 'string' },
	cpus: { type: 'string' },
	project: { type: 'string', short: 'p' },
	prefix: { type: 'string' },
	node: { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const attachFlags: FlagSpec = {
	prefix: { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const deleteFlags: FlagSpec = {
	purge: { type: 'boolean' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const enableFlags: FlagSpec = {
	accept: { type: 'string', multiple: true },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const createKeyFlags: FlagSpec = {
	models: { type: 'string' },
	rpm: { type: 'string' },
	tpm: { type: 'string' },
	'daily-tokens': { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const gatewayAttachFlags: FlagSpec = {
	'no-openai-env': { type: 'boolean' },
	models: { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const addProviderFlags: FlagSpec = {
	kind: { type: 'string' },
	'base-url': { type: 'string' },
	'api-key': { type: 'string' },
	models: { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const setAliasFlags: FlagSpec = {
	target: { type: 'string', multiple: true },
	'timeout-ms': { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

export async function aiCommand(argv: string[]): Promise<void> {
	const group = argv[0];
	if (!group || group === '--help' || group === '-h' || group === 'help') {
		process.stdout.write(usage);
		return;
	}

	if (group === 'catalogue' || group === 'catalog') {
		const parsed = parseArgs(argv.slice(1), jsonFlag);
		if (parsed.has('help')) {
			process.stdout.write(usage);
			return;
		}
		rejectExtraPositionals(parsed, 0, 'yoal ai catalogue');
		const client = await authenticatedClient();
		const { catalogue, raw } = await client.listAiCatalogue();
		if (parsed.has('json')) return printJson(raw);
		if (catalogue.length === 0) {
			process.stdout.write('No AI catalogue entries found.\n');
			return;
		}
		process.stdout.write(
			`${renderTable(
				['ID', 'MODEL', 'ENGINE', 'TASKS', 'WEIGHTS', 'MIN RAM', 'LICENCE', 'STATE'],
				formatCatalogueRows(catalogue),
			)}\n`,
		);
		return;
	}

	if (group === 'models' || group === 'model') {
		const sub = argv[1] && !argv[1].startsWith('-') ? argv[1] : 'list';
		const rest = argv[1] && !argv[1].startsWith('-') ? argv.slice(2) : argv.slice(1);
		if (sub === 'list' || sub === 'ls') {
			const parsed = parseArgs(rest, jsonFlag);
			rejectExtraPositionals(parsed, 0, 'yoal ai models list');
			const client = await authenticatedClient();
			const { models, raw } = await client.listAiModels();
			if (parsed.has('json')) return printJson(raw);
			if (models.length === 0) {
				process.stdout.write('No enabled AI models. Run `yoal ai catalogue` and `yoal ai models enable <id>`.\n');
				return;
			}
			process.stdout.write(
				`${renderTable(
					['NAME', 'SCOPE', 'ENGINE', 'TASKS', 'WEIGHTS', 'MIN RAM', 'LICENCE', 'STATUS'],
					formatModelRows(models),
				)}\n`,
			);
			return;
		}
		if (sub === 'enable') {
			const parsed = parseArgs(rest, enableFlags);
			const id = requirePositional(parsed, 0, 'catalogue id');
			rejectExtraPositionals(parsed, 1, 'yoal ai models enable');
			const accepted = parsed.strings('accept');
			const client = await authenticatedClient();
			const { model, raw } = await client.enableAiCatalogueModel(id, accepted);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Enabled model ${model.name} (${model.engine}, ${formatAiBytes(model.bytes)}).\n`);
			return;
		}
		throw new UsageError(`Unknown ai models command "${sub}".\n\n${usage}`);
	}

	if (group === 'servers' || group === 'server') {
		const sub = argv[1] && !argv[1].startsWith('-') ? argv[1] : 'list';
		const rest = argv[1] && !argv[1].startsWith('-') ? argv.slice(2) : argv.slice(1);
		const client = await authenticatedClient();

		if (sub === 'list' || sub === 'ls') {
			const parsed = parseArgs(rest, jsonFlag);
			rejectExtraPositionals(parsed, 0, 'yoal ai servers list');
			const { servers, raw } = await client.listAiServers();
			if (parsed.has('json')) return printJson(raw);
			if (servers.length === 0) {
				process.stdout.write('No AI model servers.\n');
				return;
			}
			process.stdout.write(
				`${renderTable(
					['NAME', 'STATUS', 'MODEL', 'ENGINE', 'RAM', 'CPUS', 'LOOPBACK', 'ATTACHMENTS'],
					formatServerRows(servers),
				)}\n`,
			);
			return;
		}

		if (sub === 'create') {
			const parsed = parseArgs(rest, createServerFlags);
			const name = requirePositional(parsed, 0, 'server name');
			rejectExtraPositionals(parsed, 1, 'yoal ai servers create');
			const model = parsed.string('model');
			if (!model) throw new UsageError('Missing required flag --model <name>.');
			const body: Record<string, unknown> = { name, model };
			const mem = parsed.string('memory');
			if (mem) body.memoryMb = Number(mem);
			const cpus = parsed.string('cpus');
			if (cpus) body.cpus = Number(cpus);
			const project = parsed.string('project');
			if (project) body.project = project;
			const prefix = parsed.string('prefix');
			if (prefix) body.envPrefix = prefix.toUpperCase();
			const node = parsed.string('node');
			if (node) body.nodeId = node;

			const { server, raw } = await client.createAiServer(body);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(
				`Created AI server ${server.name} (${server.modelName} on ${server.engine}, ${server.memoryMb} MB RAM).\n`,
			);
			return;
		}

		if (sub === 'info' || sub === 'show') {
			const parsed = parseArgs(rest, jsonFlag);
			const name = requirePositional(parsed, 0, 'server name');
			rejectExtraPositionals(parsed, 1, 'yoal ai servers info');
			const { server, raw } = await client.getAiServer(name);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(
				[
					`Name:       ${server.name} (${server.id})`,
					`Status:     ${server.status}`,
					`Model:      ${server.modelName} (${server.tasks.join(', ')})`,
					`Engine:     ${server.engine} ${server.engineVersion} (${server.protocol})`,
					`Resources:  ${server.memoryMb} MB RAM, ${server.cpus} vCPU`,
					`Loopback:   ${server.hostPort ? `127.0.0.1:${server.hostPort}` : '-'}`,
					`Attached:   ${server.attachments.map((a) => `${a.projectSlug} (${a.envPrefix}_URL)`).join(', ') || 'none'}`,
				].join('\n') + '\n',
			);
			return;
		}

		if (sub === 'attach') {
			const parsed = parseArgs(rest, attachFlags);
			const project = requirePositional(parsed, 0, 'project');
			const server = requirePositional(parsed, 1, 'server');
			rejectExtraPositionals(parsed, 2, 'yoal ai servers attach');
			const prefix = parsed.string('prefix');
			const res = await client.attachAiServer(project, {
				server,
				...(prefix ? { envPrefix: prefix.toUpperCase() } : {}),
			});
			if (parsed.has('json')) return printJson(res.raw);
			process.stdout.write(`Attached ${server} to ${project} (${res.attachment.envPrefix}_URL).\n`);
			if (res.warning) process.stdout.write(`Note: ${res.warning}\n`);
			return;
		}

		if (sub === 'detach') {
			const parsed = parseArgs(rest, jsonFlag);
			const project = requirePositional(parsed, 0, 'project');
			const server = requirePositional(parsed, 1, 'server');
			rejectExtraPositionals(parsed, 2, 'yoal ai servers detach');
			const raw = await client.detachAiServer(project, server);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Detached ${server} from ${project}.\n`);
			return;
		}

		if (sub === 'restart') {
			const parsed = parseArgs(rest, jsonFlag);
			const name = requirePositional(parsed, 0, 'server name');
			rejectExtraPositionals(parsed, 1, 'yoal ai servers restart');
			const { server, raw } = await client.restartAiServer(name);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Restarting AI server ${server.name}.\n`);
			return;
		}

		if (sub === 'delete' || sub === 'rm') {
			const parsed = parseArgs(rest, deleteFlags);
			const name = requirePositional(parsed, 0, 'server name');
			rejectExtraPositionals(parsed, 1, 'yoal ai servers delete');
			const raw = await client.deleteAiServer(name, parsed.has('purge'));
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Deleted AI server ${name}.\n`);
			return;
		}

		throw new UsageError(`Unknown ai servers command "${sub}".\n\n${usage}`);
	}

	if (group === 'keys' || group === 'key') {
		const sub = argv[1] && !argv[1].startsWith('-') ? argv[1] : 'list';
		const rest = argv[1] && !argv[1].startsWith('-') ? argv.slice(2) : argv.slice(1);
		const client = await authenticatedClient();

		if (sub === 'list' || sub === 'ls') {
			const parsed = parseArgs(rest, jsonFlag);
			rejectExtraPositionals(parsed, 0, 'yoal ai keys list');
			const { keys, raw } = await client.listAiKeys();
			if (parsed.has('json')) return printJson(raw);
			if (keys.length === 0) {
				process.stdout.write('No AI keys issued.\n');
				return;
			}
			process.stdout.write(
				`${renderTable(
					['ID', 'NAME', 'KEY', 'MODELS', 'RPM', 'STATE'],
					keys.map((k) => [
						k.id,
						k.name,
						`${k.start}…`,
						k.models.join(','),
						String(k.limits.rpm),
						k.revokedAt ? 'revoked' : 'active',
					]),
				)}\n`,
			);
			return;
		}
		if (sub === 'create') {
			const parsed = parseArgs(rest, createKeyFlags);
			const name = requirePositional(parsed, 0, 'key name');
			rejectExtraPositionals(parsed, 1, 'yoal ai keys create');
			const modelsStr = parsed.string('models');
			const models = modelsStr ? modelsStr.split(',').map((s) => s.trim()).filter(Boolean) : ['*'];
			const limits: Record<string, number> = {};
			if (parsed.string('rpm')) limits.rpm = Number(parsed.string('rpm'));
			if (parsed.string('tpm')) limits.tpm = Number(parsed.string('tpm'));
			if (parsed.string('daily-tokens')) limits.dailyTokenBudget = Number(parsed.string('daily-tokens'));
			const minted = await client.createAiKey({ name, models, limits });
			if (parsed.has('json')) return printJson(minted.raw);
			process.stdout.write(`Created AI key ${minted.accessKey.id} (${name}). Save it now:\n${minted.key}\n`);
			return;
		}
		if (sub === 'revoke' || sub === 'rm' || sub === 'delete') {
			const parsed = parseArgs(rest, jsonFlag);
			const id = requirePositional(parsed, 0, 'key id');
			rejectExtraPositionals(parsed, 1, 'yoal ai keys revoke');
			const raw = await client.revokeAiKey(id);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Revoked AI key ${id}.\n`);
			return;
		}
		throw new UsageError(`Unknown ai keys command "${sub}".\n\n${usage}`);
	}

	if (group === 'usage') {
		const parsed = parseArgs(argv.slice(1), jsonFlag);
		rejectExtraPositionals(parsed, 0, 'yoal ai usage');
		const client = await authenticatedClient();
		const { usage: summary, raw } = await client.getAiUsage();
		if (parsed.has('json')) return printJson(raw);
		process.stdout.write(
			`Requests: ${summary.totals.requests}  Errors: ${summary.totals.errors}  Tokens: ${summary.totals.inputTokens} in / ${summary.totals.outputTokens} out  Images: ${summary.totals.images}  Pages: ${summary.totals.pages}  Audio: ${summary.totals.audioSeconds}s\n`,
		);
		if (summary.rows.length > 0) {
			process.stdout.write(
				`\n${renderTable(
					['HOUR (UTC)', 'ROUTE', 'TASK', 'REQS', 'TOKENS', 'AVG MS'],
					summary.rows.slice(0, 30).map((r) => [
						new Date(r.hour).toISOString().slice(0, 16),
						r.route,
						r.task,
						String(r.requests),
						`${r.inputTokens}/${r.outputTokens}`,
						String(r.avgLatencyMs),
					]),
				)}\n`,
			);
		}
		return;
	}

	if (group === 'gateway') {
		const sub = argv[1];
		const rest = argv.slice(2);
		const client = await authenticatedClient();
		if (sub === 'attach') {
			const parsed = parseArgs(rest, gatewayAttachFlags);
			const project = requirePositional(parsed, 0, 'project');
			rejectExtraPositionals(parsed, 1, 'yoal ai gateway attach');
			const modelsStr = parsed.string('models');
			const res = await client.attachAiGateway(project, {
				injectOpenaiEnv: !parsed.has('no-openai-env'),
				...(modelsStr ? { models: modelsStr.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
			});
			if (parsed.has('json')) return printJson(res.raw);
			process.stdout.write(`Attached AI gateway to project ${project}.\n`);
			return;
		}
		if (sub === 'detach') {
			const parsed = parseArgs(rest, jsonFlag);
			const project = requirePositional(parsed, 0, 'project');
			rejectExtraPositionals(parsed, 1, 'yoal ai gateway detach');
			const raw = await client.detachAiGateway(project);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Detached AI gateway from project ${project}.\n`);
			return;
		}
		throw new UsageError(`Unknown ai gateway command "${sub ?? ''}".\n\n${usage}`);
	}

	if (group === 'providers' || group === 'provider') {
		const sub = argv[1] && !argv[1].startsWith('-') ? argv[1] : 'list';
		const rest = argv[1] && !argv[1].startsWith('-') ? argv.slice(2) : argv.slice(1);
		const client = await authenticatedClient();

		if (sub === 'list' || sub === 'ls') {
			const parsed = parseArgs(rest, jsonFlag);
			rejectExtraPositionals(parsed, 0, 'yoal ai providers list');
			const { providers, raw } = await client.listAiProviders();
			if (parsed.has('json')) return printJson(raw);
			if (providers.length === 0) {
				process.stdout.write('No external AI providers connected.\n');
				return;
			}
			process.stdout.write(
				`${renderTable(
					['NAME', 'KIND', 'BASE URL', 'ROUTE PREFIX', 'STATE'],
					providers.map((p) => [
						p.name,
						p.kind,
						p.baseUrl,
						`${p.routePrefix}<model>`,
						p.enabled ? 'enabled' : 'disabled',
					]),
				)}\n`,
			);
			return;
		}
		if (sub === 'add' || sub === 'create') {
			const parsed = parseArgs(rest, addProviderFlags);
			const name = requirePositional(parsed, 0, 'provider name');
			rejectExtraPositionals(parsed, 1, 'yoal ai providers add');
			const rawKind = parsed.string('kind') ?? 'openai-compatible';
			if (rawKind !== 'openai-compatible' && rawKind !== 'anthropic') {
				throw new UsageError('--kind must be "openai-compatible" or "anthropic".');
			}
			const apiKey = parsed.string('api-key') ?? process.env.YOAL_PROVIDER_API_KEY;
			if (!apiKey) {
				throw new UsageError('Pass --api-key <key> or set YOAL_PROVIDER_API_KEY.');
			}
			const modelsStr = parsed.string('models');
			const models = modelsStr ? modelsStr.split(',').map((s) => s.trim()).filter(Boolean) : [];
			const { provider, raw } = await client.createAiProvider({
				name,
				kind: rawKind,
				baseUrl: parsed.string('base-url'),
				apiKey,
				models,
			});
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Connected AI provider "${provider.name}" (${provider.kind}) at ${provider.routePrefix}<model>\n`);
			return;
		}
		if (sub === 'rm' || sub === 'delete' || sub === 'remove') {
			const parsed = parseArgs(rest, jsonFlag);
			const idOrName = requirePositional(parsed, 0, 'provider name or id');
			rejectExtraPositionals(parsed, 1, 'yoal ai providers rm');
			const raw = await client.deleteAiProvider(idOrName);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Removed AI provider "${idOrName}".\n`);
			return;
		}
		throw new UsageError(`Unknown ai providers command "${sub}".\n\n${usage}`);
	}

	if (group === 'aliases' || group === 'alias') {
		const sub = argv[1] && !argv[1].startsWith('-') ? argv[1] : 'list';
		const rest = argv[1] && !argv[1].startsWith('-') ? argv.slice(2) : argv.slice(1);
		const client = await authenticatedClient();

		if (sub === 'list' || sub === 'ls') {
			const parsed = parseArgs(rest, jsonFlag);
			rejectExtraPositionals(parsed, 0, 'yoal ai aliases list');
			const { aliases, raw } = await client.listAiAliases();
			if (parsed.has('json')) return printJson(raw);
			if (aliases.length === 0) {
				process.stdout.write('No AI aliases configured.\n');
				return;
			}
			process.stdout.write(
				`${renderTable(
					['NAME', 'TARGETS', 'FALLBACK ON'],
					aliases.map((a) => [
						a.name,
						a.targets.map((t) => t.route).join(' -> '),
						a.fallbackOn.join(','),
					]),
				)}\n`,
			);
			return;
		}
		if (sub === 'set' || sub === 'create' || sub === 'add') {
			const parsed = parseArgs(rest, setAliasFlags);
			const name = requirePositional(parsed, 0, 'alias name');
			rejectExtraPositionals(parsed, 1, 'yoal ai aliases set');
			const rawTargets = parsed.strings('target');
			const targets = rawTargets
				.flatMap((entry) => entry.split(','))
				.map((s) => s.trim())
				.filter(Boolean)
				.map((route) => ({ route }));
			if (targets.length === 0) {
				throw new UsageError('Provide at least one --target <route> (repeatable or comma-separated).');
			}
			const timeoutStr = parsed.string('timeout-ms');
			const { alias, raw } = await client.createAiAlias({
				name,
				targets,
				...(timeoutStr ? { timeoutMs: Number(timeoutStr) } : {}),
			});
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Created AI alias "${alias.name}" -> ${alias.targets.map((t) => t.route).join(' -> ')}\n`);
			return;
		}
		if (sub === 'rm' || sub === 'delete' || sub === 'remove') {
			const parsed = parseArgs(rest, jsonFlag);
			const idOrName = requirePositional(parsed, 0, 'alias name or id');
			rejectExtraPositionals(parsed, 1, 'yoal ai aliases rm');
			const raw = await client.deleteAiAlias(idOrName);
			if (parsed.has('json')) return printJson(raw);
			process.stdout.write(`Removed AI alias "${idOrName}".\n`);
			return;
		}
		throw new UsageError(`Unknown ai aliases command "${sub}".\n\n${usage}`);
	}

	throw new UsageError(`Unknown ai group "${group}".\n\n${usage}`);
}
