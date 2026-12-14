import { createHash } from 'node:crypto';
import { nodes } from '@yoal/db';
import {
	FEATURE_FLAGS,
	NODE_ENV_CAPABILITY,
	NODE_FLAG_FEATURES,
	NODE_SETTINGS,
	featureEnvKey,
	validateNodeSetting,
	type NodeEnvPayload,
	type Principal,
} from '@yoal/contracts';
import { nodeHasCapability } from './capability-gate.ts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { canonicalJson } from './control-enrolment.ts';
import { ForbiddenError, NotFoundError, ValidationError } from './errors.ts';

/**
 * Platform → Environment → Values → Nodes (node-settings.ts in contracts): the dashboard's values for each node's
 * `agent.env`, as a fleet default plus per-node overrides, in the `settings` table (sealed: a git
 * token or SSH key is among them). A node gets a digest in desired state and fetches its merged
 * values from `/api/agent/node-env`; its root helper writes them and restarts the agent.
 *
 * The agent-read feature flags are added for every node from the control plane's own values, so
 * Platform → Environment → Switches reaches the agents too, not only the control host.
 */

const KEY_ORG = 'platform';
const FLEET = 'node-env:fleet';
const nodeKey = (nodeId: string) => `node-env:node:${nodeId}`;

export interface NodeEnvView {
	scope: 'fleet' | string;
	/** Non-secret values saved for this scope (not merged). */
	values: Record<string, string>;
	/** Secret and file keys that have a value here. */
	secretsSet: string[];
	/** For a node: the fleet values it inherits (non-secret), and what it reported last. */
	inherited: Record<string, string>;
	lastReport: { digest: string; outcome: string; message: string | null; at: string } | null;
	expectedDigest: string | null;
}

export class NodeEnvService {
	constructor(private readonly ctx: CoreContext) {}

	view(principal: Principal, scope: 'fleet' | string): NodeEnvView {
		this.assert(principal);
		if (scope !== 'fleet') this.requireNode(scope);
		const own = this.read(scope === 'fleet' ? FLEET : nodeKey(scope));
		const fleet = scope === 'fleet' ? {} : this.read(FLEET);
		const split = (values: Record<string, string>) => {
			const visible: Record<string, string> = {};
			const secrets: string[] = [];
			for (const [key, value] of Object.entries(values)) {
				const spec = NODE_SETTINGS.find((item) => item.key === key);
				if (spec?.input === 'secret' || spec?.input === 'file') secrets.push(key);
				else visible[key] = value;
			}
			return { visible, secrets };
		};
		const mine = split(own);
		const report = scope === 'fleet' ? null : this.lastReport(scope);
		return {
			scope,
			values: mine.visible,
			secretsSet: mine.secrets,
			inherited: split(fleet).visible,
			lastReport: report,
			expectedDigest: scope === 'fleet' ? null : this.payload(scope).digest,
		};
	}

	/**
	 * Replace one scope's values. `set` keys are validated; a secret or file key that is absent keeps
	 * its saved value unless listed in `clear`.
	 */
	save(principal: Principal, scope: 'fleet' | string, input: { set: Record<string, string>; clear: string[] }): NodeEnvView {
		this.assert(principal);
		if (scope !== 'fleet') this.requireNode(scope);
		const key = scope === 'fleet' ? FLEET : nodeKey(scope);
		const current = this.read(key);
		const next: Record<string, string> = {};
		for (const spec of NODE_SETTINGS) {
			const value = input.set[spec.key];
			if (value !== undefined && value !== '') {
				const problem = validateNodeSetting(spec.key, value);
				if (problem) throw new ValidationError(`${spec.label} ${problem}.`);
				next[spec.key] = spec.input === 'file' ? value.replace(/\r\n/g, '\n') : value;
			} else if ((spec.input === 'secret' || spec.input === 'file') && current[spec.key] && !input.clear.includes(spec.key)) {
				next[spec.key] = current[spec.key]!;
			}
		}
		const unknown = Object.keys(input.set).find((name) => !NODE_SETTINGS.some((spec) => spec.key === name));
		if (unknown) throw new ValidationError(`${unknown} is not a node setting.`);
		this.ctx.sqlite.run(
			'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
			[key, JSON.stringify({ sealed: this.ctx.secrets.seal(KEY_ORG, JSON.stringify(next)) }), this.ctx.now()],
		);
		this.ctx.audit.record({
			principal,
			action: 'node.env.save',
			resource: scope === 'fleet' ? 'platform' : 'node',
			resourceId: scope === 'fleet' ? undefined : scope,
			// Names only, never values.
			args: { scope, keys: Object.keys(next).sort(), cleared: input.clear },
			result: 'ok',
		});
		this.ctx.nodes.bump();
		return this.view(principal, scope);
	}

	/** Desired state: the digest, for an agent that can apply it, once anything is set for it. */
	desiredFor(node: typeof nodes.$inferSelect): { digest: string } | undefined {
		if (!nodeHasCapability(node, NODE_ENV_CAPABILITY)) return undefined;
		const payload = this.payload(node.id);
		const anything = Object.keys(payload.values).length > 0 || Object.keys(payload.files).length > 0;
		// Nothing set and every agent flag at its default: leave agent.env alone (and the payload as it was).
		const everManaged = this.read(FLEET, true) !== null || this.read(nodeKey(node.id), true) !== null;
		return anything || everManaged ? { digest: payload.digest } : undefined;
	}

	/** `/api/agent/node-env`: the merged values for one node. */
	payload(nodeId: string): NodeEnvPayload {
		const merged = { ...this.read(FLEET), ...this.read(nodeKey(nodeId)) };
		const values: Record<string, string> = {};
		const files: Record<string, string> = {};
		for (const spec of NODE_SETTINGS) {
			const value = merged[spec.key];
			if (value === undefined) continue;
			if (spec.input === 'file') files[spec.key] = value;
			else values[spec.key] = value;
		}
		// Platform → Environment → Switches reaches the agents: the control plane's value of each agent-read flag
		// (only when it differs from the default, so an untouched fleet sends nothing).
		for (const name of NODE_FLAG_FEATURES) {
			const on = featureEnabled(this.ctx.config, name);
			if (on !== defaultOf(name)) values[featureEnvKey(name)] = on ? '1' : '0';
		}
		const digest = createHash('sha256').update(canonicalJson({ values, files })).digest('hex');
		return { digest, values, files };
	}

	/** Heartbeat: the last node env the agent tried. */
	applyReport(nodeId: string, report: { digest: string; outcome: string; message: string | null; at: string } | undefined): void {
		if (!report) return;
		const last = this.lastReport(nodeId);
		if (last && last.digest === report.digest && last.outcome === report.outcome && last.message === report.message) return;
		this.ctx.sqlite.run(
			'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
			[`node-env:report:${nodeId}`, JSON.stringify(report), this.ctx.now()],
		);
	}

	private lastReport(nodeId: string): NodeEnvView['lastReport'] {
		const row = this.ctx.sqlite.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?').get(`node-env:report:${nodeId}`);
		if (!row) return null;
		try {
			return JSON.parse(row.value) as NodeEnvView['lastReport'];
		} catch {
			return null;
		}
	}

	private read(key: string): Record<string, string>;
	private read(key: string, raw: true): Record<string, string> | null;
	private read(key: string, raw = false): Record<string, string> | null {
		const row = this.ctx.sqlite.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?').get(key);
		if (!row) return raw ? null : {};
		try {
			const parsed = JSON.parse(row.value) as { sealed?: string };
			return parsed.sealed ? (JSON.parse(this.ctx.secrets.open(KEY_ORG, parsed.sealed)) as Record<string, string>) : {};
		} catch {
			return raw ? null : {};
		}
	}

	private requireNode(nodeId: string): void {
		if (!this.ctx.db.select({ id: nodes.id }).from(nodes).all().some((node) => node.id === nodeId)) throw new NotFoundError('Node');
	}

	private assert(principal: Principal): void {
		if (this.ctx.platformIam.canAdminister(principal)) return;
		throw new ForbiddenError('Node settings are for platform admins.');
	}
}

function defaultOf(name: (typeof NODE_FLAG_FEATURES)[number]): boolean {
	return FEATURE_FLAGS[name]?.default ?? true;
}
