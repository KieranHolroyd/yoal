import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { EventService } from './events.ts';
import type { CoreContext } from './context.ts';

// Only the tables emitPlatform touches: rules, brokers and the outbox.
function setup() {
	const sqlite = new Database(':memory:');
	sqlite.run('CREATE TABLE brokers (id TEXT PRIMARY KEY, deleted_at INTEGER)');
	sqlite.run(`CREATE TABLE event_rules (
		id TEXT PRIMARY KEY, org_id TEXT NOT NULL, source TEXT NOT NULL, events_json TEXT NOT NULL DEFAULT '[]',
		filter_json TEXT NOT NULL DEFAULT '{}', broker_id TEXT NOT NULL, queue TEXT NOT NULL, description TEXT,
		enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
	sqlite.run(`CREATE TABLE event_deliveries (
		id TEXT PRIMARY KEY, org_id TEXT NOT NULL, rule_id TEXT NOT NULL, broker_id TEXT NOT NULL, queue TEXT NOT NULL,
		event_type TEXT NOT NULL, body_json TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL,
		next_attempt_at INTEGER NOT NULL, leased_until INTEGER NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER,
		last_error TEXT)`);
	const ctx = { sqlite, now: () => 1_000, pipelines: undefined } as unknown as CoreContext;
	const service = new EventService(ctx) as unknown as {
		emitPlatform(orgId: string, source: 'deployments', event: string, data: object, matches: () => boolean): void;
	};
	const addRule = (id: string, brokerId: string) =>
		sqlite.run(
			`INSERT INTO event_rules (id, org_id, source, broker_id, queue, enabled, created_by, created_at, updated_at)
			 VALUES (?, 'org_1', 'deployments', ?, 'jobs', 1, 'usr_1', 0, 0)`,
			[id, brokerId],
		);
	const deliveries = () => sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM event_deliveries').get()?.n ?? 0;
	return { sqlite, service, addRule, deliveries };
}

describe('event rules and soft-deleted brokers (bug #52)', () => {
	test('a rule whose broker is deleted does not enqueue; restoring the broker resumes it', () => {
		const { sqlite, service, addRule, deliveries } = setup();
		sqlite.run("INSERT INTO brokers (id, deleted_at) VALUES ('brk_live', NULL), ('brk_gone', 500)");
		addRule('evr_live', 'brk_live');
		addRule('evr_gone', 'brk_gone');

		service.emitPlatform('org_1', 'deployments', 'created', {}, () => true);
		expect(deliveries()).toBe(1);
		const queued = sqlite.query<{ rule_id: string }, []>('SELECT rule_id FROM event_deliveries').all();
		expect(queued.map((row) => row.rule_id)).toEqual(['evr_live']);

		// Restore: the rule is still stored and enabled, so it enqueues again.
		sqlite.run("UPDATE brokers SET deleted_at = NULL WHERE id = 'brk_gone'");
		service.emitPlatform('org_1', 'deployments', 'created', {}, () => true);
		expect(deliveries()).toBe(3);
	});
});

describe('storage rule buckets (one scan per desired-state build)', () => {
	test('groups enabled storage rules by instance and ignores disabled or other-source rules', () => {
		const { sqlite, service } = setup();
		const storage = service as unknown as {
			storageRuleBuckets(): Map<string, Set<string>>;
			watchedBuckets(storageId: string, rules?: Map<string, Set<string>>): Set<string>;
		};
		const insert = (id: string, source: string, enabled: number, filter: object) =>
			sqlite.run(
				`INSERT INTO event_rules (id, org_id, source, filter_json, broker_id, queue, enabled, created_by, created_at, updated_at)
				 VALUES (?, 'org_1', ?, ?, 'brk_1', 'jobs', ?, 'usr_1', 0, 0)`,
				[id, source, JSON.stringify(filter), enabled],
			);
		insert('evr_a', 'storage', 1, { storageId: 'str_1', bucket: 'uploads' });
		insert('evr_b', 'storage', 1, { storageId: 'str_1', bucket: 'logs' });
		insert('evr_c', 'storage', 1, { storageId: 'str_2', bucket: 'uploads' });
		insert('evr_off', 'storage', 0, { storageId: 'str_1', bucket: 'disabled' });
		insert('evr_src', 'deployments', 1, { storageId: 'str_1', bucket: 'other' });
		insert('evr_nob', 'storage', 1, { storageId: 'str_1' });

		const rules = storage.storageRuleBuckets();
		expect([...(rules.get('str_1') ?? [])].sort()).toEqual(['logs', 'uploads']);
		expect([...(rules.get('str_2') ?? [])]).toEqual(['uploads']);
		expect(rules.has('str_3')).toBe(false);
		expect([...storage.watchedBuckets('str_1', rules)].sort()).toEqual(['logs', 'uploads']);
		expect(storage.watchedBuckets('str_1').has('disabled')).toBe(false);
	});
});
