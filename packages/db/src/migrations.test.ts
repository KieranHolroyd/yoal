import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, migrations, platformDbPath } from './index.ts';

describe('platform database file', () => {
	test('prefers a populated skiff.db over an empty yoal.db from a failed upgrade', () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-db-path-'));
		try {
			const current = join(dir, 'yoal.db');
			const legacy = join(dir, 'skiff.db');
			const empty = new Database(current, { create: true, strict: true });
			empty.run('CREATE TABLE user (id TEXT PRIMARY KEY)');
			empty.close();
			const populated = new Database(legacy, { create: true, strict: true });
			populated.run('CREATE TABLE user (id TEXT PRIMARY KEY)');
			populated.run("INSERT INTO user (id) VALUES ('user_1')");
			populated.close();

			expect(platformDbPath(dir)).toBe(legacy);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * The Skiff → Yoal rename must not replay the migration stream on an existing install: most
 * migrations are non-idempotent `ALTER TABLE`s, so a fresh ledger answers every page with a 500.
 */
describe('legacy migration ledger', () => {
	test('renames skiff_migrations instead of rerunning every migration', () => {
		const sqlite = new Database(':memory:', { create: true, strict: true });
		sqlite.run('CREATE TABLE skiff_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
		for (const migration of migrations)
			sqlite.run('INSERT INTO skiff_migrations (id, applied_at) VALUES (?, ?)', [
				migration.id,
				Date.now()
			]);

		const ran = migrate(sqlite);

		expect(ran).toEqual([]);
		expect(
			sqlite.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'yoal_migrations'").get()
		).toBeTruthy();
		expect(
			sqlite.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skiff_migrations'").get()
		).toBeNull();
		expect(sqlite.query('SELECT count(*) AS n FROM yoal_migrations').get()).toEqual({
			n: migrations.length
		});
		sqlite.close();
	});
});

describe('migration aliases', () => {
	test('records a renamed migration as applied instead of rerunning it', () => {
		const sqlite = new Database(':memory:', { create: true, strict: true });
		sqlite.run('CREATE TABLE yoal_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');

		const apply = (id: string) => {
			const migration = migrations.find((entry) => entry.id === id);
			if (!migration) throw new Error(`missing migration ${id}`);
			sqlite.run(migration.sql);
			sqlite.run('INSERT INTO yoal_migrations (id, applied_at) VALUES (?, ?)', [id, Date.now()]);
		};

		apply('0001_init.sql');
		apply('0002_cli_login_codes.sql');
		// The pre-rename id, with the same schema change, already recorded.
		const promoted = migrations.find((entry) => entry.id === '0004_deployment_promoted_at.sql')!;
		sqlite.run(promoted.sql);
		sqlite.run("INSERT INTO yoal_migrations (id, applied_at) VALUES ('0003_deployment_promoted_at.sql', ?)", [Date.now()]);

		expect(() => migrate(sqlite)).not.toThrow();
		const ids = sqlite
			.query<{ id: string }, []>('SELECT id FROM yoal_migrations ORDER BY id')
			.all()
			.map((row) => row.id);
		expect(ids).toContain('0004_deployment_promoted_at.sql');
		expect(ids).toContain('0003_v2_backend.sql');
		const columns = sqlite
			.query<{ name: string }, []>('PRAGMA table_info(deployments)')
			.all()
			.filter((row) => row.name === 'promoted_at');
		expect(columns).toHaveLength(1);
		sqlite.close();
	});
});

describe('HA Wave 1 migrations 0118–0121 (docs/build-plan/archive/HA-WAVE-1.md)', () => {
	const wave1 = [
		'0118_node_ca.sql',
		'0119_release_phase.sql',
		'0120_object_store_kinds.sql',
		// Lane B's reserved spare: endpoint roles (H24).
		'0121_service_endpoint_roles.sql',
	];
	const tables = (sqlite: Database) =>
		new Set(sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));

	test('apply on a database at 0117 and backfill existing object-store targets as s3', () => {
		const sqlite = new Database(':memory:', { create: true, strict: true });
		sqlite.run('CREATE TABLE yoal_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
		for (const migration of migrations) {
			if (Number(migration.id.slice(0, 4)) > 117) continue;
			sqlite.run(migration.sql);
			sqlite.run('INSERT INTO yoal_migrations (id, applied_at) VALUES (?, ?)', [migration.id, 1]);
		}
		expect(tables(sqlite).has('node_ca')).toBe(false);
		sqlite.run(
			`INSERT INTO backup_targets (id, org_id, name, kind, endpoint, bucket, region, path_prefix, access_key_sealed, secret_sealed, object_lock, created_at, updated_at)
			 VALUES ('bt_s3', NULL, 'r2-main', 's3', 'https://acc.r2.cloudflarestorage.com', 'yoal', 'auto', 'yoal/backups', 'ak', 'sk', 1, 1, 1)`,
		);
		sqlite.run(
			`INSERT INTO backup_targets (id, org_id, name, kind, path, created_at, updated_at)
			 VALUES ('bt_local', 'org_1', 'local-main', 'local', '/var/lib/yoal/backups', 1, 1)`,
		);

		expect(migrate(sqlite)).toEqual([...wave1, '0122_ingress_certificates.sql', '0123_ingress_drift.sql', '0124_shared_certificates.sql', '0125_control_epoch.sql', '0126_replica_durability.sql', '0127_replica_rewind.sql', '0128_sync_switchover_rewind.sql', '0129_db_failover_policy.sql', '0130_drills_slo.sql', '0131_node_drills.sql', '0132_regions.sql', '0133_attachment_gateway_marker.sql', '0134_ha_drills.sql', '0135_join_token_roles.sql', '0136_region_promotion_break_glass.sql', '0137_cloud_shells.sql', '0138_cloud_shell_message.sql', '0139_cloud_shell_settings.sql', '0140_overlay_mesh.sql', '0141_database_public_access.sql', '0142_logs_explorer.sql', '0143_log_ingest_archive.sql', '0144_backup_target_choices.sql', '0145_disk_pools.sql', '0146_disk_pool_drain_witness.sql', '0147_drain_replica_moves.sql', '0148_org_lifecycle.sql', '0149_cron.sql', '0150_share_backup_targets.sql', '0151_ai.sql', '0152_ai_gateway.sql', '0153_ai_providers_aliases.sql', '0154_ai_policies_jobs.sql', '0155_ha_planes.sql', '0156_inbox.sql', '0157_ai_alias_cache.sql', '0158_pr_previews.sql', '0159_fleet_health.sql', '0160_deploy_runtime_ux.sql', '0161_data_services.sql', '0162_build_detect.sql', '0163_alerts_uptime_status.sql', '0164_fleet_ops.sql', '0165_ai_limit_windows.sql', '0166_org_access_policy.sql', '0167_dashboard_snapshots.sql', '0168_app_error_assignee.sql', '0169_notification_digest.sql', '0170_cleanup_indexes.sql', '0171_hotpath_and_revocation_indexes.sql', '0172_node_resource_history.sql', '0173_ai_service_endpoints.sql', '0174_db_index_tuning.sql', '0175_gateway_networks.sql', '0176_log_event_attributes.sql', '0177_page_openings.sql', '0178_email_receiving.sql', '0179_email_spam_filter.sql']);

		const rows = sqlite
			.query<{ id: string; kind: string; store_kind: string | null; store_options_json: string; object_lock: number; immutable_retention_days: number | null; secret_sealed: string | null }, []>(
				'SELECT id, kind, store_kind, store_options_json, object_lock, immutable_retention_days, secret_sealed FROM backup_targets ORDER BY id',
			)
			.all();
		expect(rows).toEqual([
			{ id: 'bt_local', kind: 'local', store_kind: null, store_options_json: '{}', object_lock: 0, immutable_retention_days: null, secret_sealed: null },
			{ id: 'bt_s3', kind: 's3', store_kind: 's3', store_options_json: '{}', object_lock: 1, immutable_retention_days: null, secret_sealed: 'sk' },
		]);
		expect(() => sqlite.run("UPDATE backup_targets SET store_kind = 'ftp' WHERE id = 'bt_s3'")).toThrow();
		sqlite.close();
	});
});

describe('HA Wave 4 migrations 0129–0130 (docs/build-plan/archive/HA-WAVE-4.md)', () => {

	test('upgrades a populated 0128 database without changing existing rows', () => {
		const sqlite = new Database(':memory:', { create: true, strict: true });
		sqlite.run('CREATE TABLE yoal_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
		for (const migration of migrations) {
			if (Number(migration.id.slice(0, 4)) > 128) continue;
			sqlite.run(migration.sql);
			sqlite.run('INSERT INTO yoal_migrations (id, applied_at) VALUES (?, ?)', [migration.id, 1]);
		}
		sqlite.run(
			`INSERT INTO databases (id, org_id, name, version, node_id, host_port, memory_mb, owner_secret, monitor_secret, created_by, created_at, updated_at)
			 VALUES ('db_old', 'org_1', 'old', '16', 'nod_1', 5432, 256, 'owner', 'monitor', 'user_1', 1, 1)`,
		);
		sqlite.run(
			`INSERT INTO database_failovers (id, database_id, from_node_id, to_node_id, generation, status, started_at)
			 VALUES ('dbf_old', 'db_old', 'nod_1', 'nod_2', 1, 'completed', 1)`,
		);

		expect(migrate(sqlite)).toEqual(['0129_db_failover_policy.sql', '0130_drills_slo.sql', '0131_node_drills.sql', '0132_regions.sql', '0133_attachment_gateway_marker.sql', '0134_ha_drills.sql', '0135_join_token_roles.sql', '0136_region_promotion_break_glass.sql', '0137_cloud_shells.sql', '0138_cloud_shell_message.sql', '0139_cloud_shell_settings.sql', '0140_overlay_mesh.sql', '0141_database_public_access.sql', '0142_logs_explorer.sql', '0143_log_ingest_archive.sql', '0144_backup_target_choices.sql', '0145_disk_pools.sql', '0146_disk_pool_drain_witness.sql', '0147_drain_replica_moves.sql', '0148_org_lifecycle.sql', '0149_cron.sql', '0150_share_backup_targets.sql', '0151_ai.sql', '0152_ai_gateway.sql', '0153_ai_providers_aliases.sql', '0154_ai_policies_jobs.sql', '0155_ha_planes.sql', '0156_inbox.sql', '0157_ai_alias_cache.sql', '0158_pr_previews.sql', '0159_fleet_health.sql', '0160_deploy_runtime_ux.sql', '0161_data_services.sql', '0162_build_detect.sql', '0163_alerts_uptime_status.sql', '0164_fleet_ops.sql', '0165_ai_limit_windows.sql', '0166_org_access_policy.sql', '0167_dashboard_snapshots.sql', '0168_app_error_assignee.sql', '0169_notification_digest.sql', '0170_cleanup_indexes.sql', '0171_hotpath_and_revocation_indexes.sql', '0172_node_resource_history.sql', '0173_ai_service_endpoints.sql', '0174_db_index_tuning.sql', '0175_gateway_networks.sql', '0176_log_event_attributes.sql', '0177_page_openings.sql', '0178_email_receiving.sql', '0179_email_spam_filter.sql']);

		expect(
			sqlite
				.query<{ failover_mode: string; accept_data_loss: number; auto_armed_at: number | null; last_failover_drill_at: number | null; failover_evidence_json: string }, []>(
					"SELECT failover_mode, accept_data_loss, auto_armed_at, last_failover_drill_at, failover_evidence_json FROM databases WHERE id = 'db_old'",
				)
				.get(),
		).toEqual({
			failover_mode: 'manual',
			accept_data_loss: 0,
			auto_armed_at: null,
			last_failover_drill_at: null,
			failover_evidence_json: '{}',
		});
		expect(
			sqlite
				.query<{ promotion_source: string; evidence_json: string }, []>(
					"SELECT promotion_source, evidence_json FROM database_failovers WHERE id = 'dbf_old'",
				)
				.get(),
		).toEqual({ promotion_source: 'manual', evidence_json: '{}' });

		sqlite.run(
			`INSERT INTO database_failover_drills (id, database_id, status, started_at, created_by, created_at)
			 VALUES ('drl_old', 'db_old', 'passed', 1, 'user_1', 1)`,
		);
		expect(
			sqlite
				.query<{ drill_database_id: string | null; durability: string; time_to_writable_ms: number | null; lost_commits: number | null; generation: number }, []>(
					"SELECT drill_database_id, durability, time_to_writable_ms, lost_commits, generation FROM database_failover_drills WHERE id = 'drl_old'",
				)
				.get(),
		).toEqual({ drill_database_id: null, durability: 'async', time_to_writable_ms: null, lost_commits: null, generation: 0 });
		expect(() => sqlite.run("UPDATE database_failover_drills SET time_to_writable_ms = -1 WHERE id = 'drl_old'")).toThrow();
		expect(() => sqlite.run("UPDATE database_failover_drills SET lost_commits = -1 WHERE id = 'drl_old'")).toThrow();
		expect(() => sqlite.run("UPDATE database_failover_drills SET durability = 'sync-ish' WHERE id = 'drl_old'")).toThrow();
		expect(() => sqlite.run("UPDATE database_failover_drills SET generation = -1 WHERE id = 'drl_old'")).toThrow();
		sqlite.close();
	});
	test('0133 keeps every app that already uses the endpoint gateway on it, and marks nothing else', () => {
		const sqlite = new Database(':memory:', { create: true, strict: true });
		sqlite.run('CREATE TABLE yoal_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
		for (const migration of migrations) {
			if (Number(migration.id.slice(0, 4)) >= 133) continue;
			sqlite.run(migration.sql);
			sqlite.run('INSERT INTO yoal_migrations (id, applied_at) VALUES (?, ?)', [migration.id, 1]);
		}
		const workload = (id: string, project: string, runtime: string, node: string) =>
			sqlite.run(
				`INSERT INTO workloads (id, org_id, project_id, deployment_id, node_id, runtime, spec_json, memory_mb, created_at, updated_at)
				 VALUES (?, 'org_1', ?, 'dep', ?, ?, '{}', 128, 1, 1)`,
				[id, project, node, runtime],
			);
		const attach = (project: string, database: string) =>
			sqlite.run(
				`INSERT INTO database_attachments (id, org_id, database_id, project_id, created_by, created_at) VALUES (?, 'org_1', ?, ?, 'u', 1)`,
				[`att_${project}`, database, project],
			);
		const endpoint = (consumer: string, database: string, role: string, upstream: string, port: number) =>
			sqlite.run(
				`INSERT INTO service_endpoints (id, consumer_node_id, service_kind, service_id, role, local_port, upstream_node_id, upstream_port, version, created_at, updated_at)
				 VALUES (?, ?, 'database', ?, ?, ?, ?, 5432, 0, 1, 1)`,
				[`sep_${consumer}_${database}_${role}`, consumer, database, role, port, upstream],
			);
		// Same-node gateway endpoint, a remote container, a remote process app (C2, no gateway), and a
		// same-node app with no endpoint (connects directly).
		workload('w_same', 'p_same', 'container', 'n1');
		attach('p_same', 'db1');
		endpoint('n1', 'db1', 'primary', 'n1', 21000);
		// A replica served reads on main, so p_same already has <P>_READ_* through this row.
		endpoint('n1', 'db1', 'read', 'n9', 23000);
		workload('w_box', 'p_box', 'container', 'n2');
		attach('p_box', 'db2');
		endpoint('n2', 'db2', 'primary', 'n3', 21000);
		workload('w_proc', 'p_proc', 'process', 'n4');
		attach('p_proc', 'db2');
		endpoint('n4', 'db2', 'primary', 'n3', 21000);
		workload('w_direct', 'p_direct', 'container', 'n3');
		attach('p_direct', 'db2');
		expect(migrate(sqlite)).toEqual(['0133_attachment_gateway_marker.sql', '0134_ha_drills.sql', '0135_join_token_roles.sql', '0136_region_promotion_break_glass.sql', '0137_cloud_shells.sql', '0138_cloud_shell_message.sql', '0139_cloud_shell_settings.sql', '0140_overlay_mesh.sql', '0141_database_public_access.sql', '0142_logs_explorer.sql', '0143_log_ingest_archive.sql', '0144_backup_target_choices.sql', '0145_disk_pools.sql', '0146_disk_pool_drain_witness.sql', '0147_drain_replica_moves.sql', '0148_org_lifecycle.sql', '0149_cron.sql', '0150_share_backup_targets.sql', '0151_ai.sql', '0152_ai_gateway.sql', '0153_ai_providers_aliases.sql', '0154_ai_policies_jobs.sql', '0155_ha_planes.sql', '0156_inbox.sql', '0157_ai_alias_cache.sql', '0158_pr_previews.sql', '0159_fleet_health.sql', '0160_deploy_runtime_ux.sql', '0161_data_services.sql', '0162_build_detect.sql', '0163_alerts_uptime_status.sql', '0164_fleet_ops.sql', '0165_ai_limit_windows.sql', '0166_org_access_policy.sql', '0167_dashboard_snapshots.sql', '0168_app_error_assignee.sql', '0169_notification_digest.sql', '0170_cleanup_indexes.sql', '0171_hotpath_and_revocation_indexes.sql', '0172_node_resource_history.sql', '0173_ai_service_endpoints.sql', '0174_db_index_tuning.sql', '0175_gateway_networks.sql', '0176_log_event_attributes.sql', '0177_page_openings.sql', '0178_email_receiving.sql', '0179_email_spam_filter.sql']);
		const marked = sqlite
			.query<{ id: string }, []>('SELECT id FROM workloads WHERE endpoints_gateway = 1 ORDER BY id')
			.all()
			.map((row) => row.id);
		expect(marked).toEqual(['w_box', 'w_same']);
		// Only the attachment that already had read variables keeps them; nobody gains them here.
		expect(
			sqlite
				.query<{ project_id: string }, []>('SELECT project_id FROM database_attachments WHERE read_endpoint = 1 ORDER BY project_id')
				.all()
				.map((row) => row.project_id),
		).toEqual(['p_same']);
		expect(sqlite.query<{ k: string | null }, []>('SELECT upstreams_key AS k FROM service_endpoints LIMIT 1').get()!.k).toBeNull();
		sqlite.close();
	});
});

describe('HA Wave 5 migration 0132 (docs/build-plan/archive/HA-WAVE-5.md)', () => {
	const columns = (sqlite: Database, table: string) =>
		sqlite.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name);
	const insertNode = (sqlite: Database, id: string) =>
		sqlite.run(
			`INSERT INTO nodes (id, name, mode, status, token_hash, created_at, updated_at) VALUES (?, ?, 'worker', 'online', 'hash', 1, 1)`,
			[id, id],
		);
	const insertDatabase = (sqlite: Database, id: string) =>
		sqlite.run(
			`INSERT INTO databases (id, org_id, name, version, node_id, host_port, memory_mb, owner_secret, monitor_secret, created_by, created_at, updated_at)
			 VALUES (?, 'org_1', ?, '16', 'nod_1', 5432, 256, 'owner', 'monitor', 'user_1', 1, 1)`,
			[id, id],
		);

	test('upgrades a populated 0131 database: every node is in the default region, no database has a standby region', () => {
		const sqlite = new Database(':memory:', { create: true, strict: true });
		sqlite.run('CREATE TABLE yoal_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
		for (const migration of migrations) {
			if (Number(migration.id.slice(0, 4)) > 131) continue;
			sqlite.run(migration.sql);
			sqlite.run('INSERT INTO yoal_migrations (id, applied_at) VALUES (?, ?)', [migration.id, 1]);
		}
		insertNode(sqlite, 'nod_1');
		insertNode(sqlite, 'nod_2');
		sqlite.run("UPDATE nodes SET zone = 'uksouth-1' WHERE id = 'nod_2'");
		insertDatabase(sqlite, 'db_old');
		sqlite.run("INSERT INTO control_state (node_id, role, epoch, updated_at) VALUES ('nod_1', 'primary', 2, 1)");
		const before = sqlite.query<Record<string, unknown>, []>('SELECT * FROM nodes ORDER BY id').all();
		const databaseBefore = sqlite.query<Record<string, unknown>, []>('SELECT * FROM databases').all();
		const controlBefore = sqlite.query<Record<string, unknown>, []>('SELECT * FROM control_state').all();

		expect(migrate(sqlite)).toEqual(['0132_regions.sql', '0133_attachment_gateway_marker.sql', '0134_ha_drills.sql', '0135_join_token_roles.sql', '0136_region_promotion_break_glass.sql', '0137_cloud_shells.sql', '0138_cloud_shell_message.sql', '0139_cloud_shell_settings.sql', '0140_overlay_mesh.sql', '0141_database_public_access.sql', '0142_logs_explorer.sql', '0143_log_ingest_archive.sql', '0144_backup_target_choices.sql', '0145_disk_pools.sql', '0146_disk_pool_drain_witness.sql', '0147_drain_replica_moves.sql', '0148_org_lifecycle.sql', '0149_cron.sql', '0150_share_backup_targets.sql', '0151_ai.sql', '0152_ai_gateway.sql', '0153_ai_providers_aliases.sql', '0154_ai_policies_jobs.sql', '0155_ha_planes.sql', '0156_inbox.sql', '0157_ai_alias_cache.sql', '0158_pr_previews.sql', '0159_fleet_health.sql', '0160_deploy_runtime_ux.sql', '0161_data_services.sql', '0162_build_detect.sql', '0163_alerts_uptime_status.sql', '0164_fleet_ops.sql', '0165_ai_limit_windows.sql', '0166_org_access_policy.sql', '0167_dashboard_snapshots.sql', '0168_app_error_assignee.sql', '0169_notification_digest.sql', '0170_cleanup_indexes.sql', '0171_hotpath_and_revocation_indexes.sql', '0172_node_resource_history.sql', '0173_ai_service_endpoints.sql', '0174_db_index_tuning.sql', '0175_gateway_networks.sql', '0176_log_event_attributes.sql', '0177_page_openings.sql', '0178_email_receiving.sql', '0179_email_spam_filter.sql']);

		const after = sqlite.query<Record<string, unknown>, []>('SELECT * FROM nodes ORDER BY id').all();
		expect(after).toEqual(before.map((row) => ({ ...row, region: 'default', agent_plane_json: null, edge_status_json: null, edge_status_at: null, taints_json: null, maintenance_reason: null, maintenance_since: null, maintenance_until: null, maintenance_by: null, gateway_networks_json: null })));
		expect(sqlite.query<Record<string, unknown>, []>('SELECT * FROM databases').all()).toEqual(
			databaseBefore.map((row) => ({
				...row,
				standby_region: null,
				backup_target_id: null,
				// 0157 (D414): scheduled backup verification, weekly by default.
				verify_interval_days: 7,
				next_verify_at: null,
				verify_scratch_id: null,
				verify_backup_id: null,
				verify_started_at: null,
				last_verify_at: null,
				last_verify_status: null,
				last_verify_error: null,
				verify_source_id: null,
			})),
		);
		expect(sqlite.query<Record<string, unknown>, []>('SELECT * FROM control_state').all()).toEqual(
			controlBefore.map((row) => ({ ...row, feature_flags_json: null })),
		);
		expect(sqlite.query<{ count: number }, []>('SELECT count(*) AS count FROM region_promotions').get()).toEqual({ count: 0 });
		// 0134 (Wave 5 lane B): an empty catalogue-drill table; a recorded result never claims a fake status.
		expect(columns(sqlite, 'ha_drills')).toEqual(expect.arrayContaining(['scenario', 'record_id', 'rto_ms', 'refused']));
		expect(() =>
			sqlite.run(
				"INSERT INTO ha_drills (id, scenario, resource_kind, resource_id, resource_name, status, created_by, created_at) VALUES ('h1', 'node-offline', 'node', 'n', 'n', 'ok', 'u', 1)",
			),
		).toThrow();
		// 0135: existing join tokens allow no roles.
		expect(columns(sqlite, 'node_join_tokens')).toContain('roles_json');
		sqlite.close();
	});
});

describe('0170 cleanup and hot-path indexes (EXPLAIN QUERY PLAN)', () => {
	const planFor = (sqlite: Database, sql: string): string =>
		sqlite
			.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
			.all()
			.map((row) => row.detail)
			.join(' ; ');

	test('real cleanup, revocation, join-settlement, GC and quota queries use their new indexes', () => {
		const sqlite = new Database(':memory:', { create: true, strict: true });
		migrate(sqlite);

		// Part 1: cleanup & join-settlement queries
		expect(planFor(sqlite, 'DELETE FROM deployments WHERE deleted_at < 1000')).toContain(
			'USING INDEX deployments_deleted_idx',
		);
		expect(planFor(sqlite, 'SELECT COUNT(*) AS count FROM deployments WHERE deleted_at IS NULL')).toContain(
			'USING COVERING INDEX deployments_deleted_idx',
		);
		expect(planFor(sqlite, 'DELETE FROM share_redemptions WHERE expires_at < 1000')).toContain(
			'USING INDEX share_redemptions_expires_idx',
		);
		expect(
			planFor(
				sqlite,
				'SELECT id, revoked_at AS revokedAt FROM share_redemptions WHERE revoked_at IS NOT NULL AND expires_at > 1000',
			),
		).toContain('USING INDEX share_redemptions_revoked_expires_idx');
		expect(planFor(sqlite, 'DELETE FROM share_links WHERE revoked_at < 1000')).toContain(
			'USING INDEX share_links_revoked_active_idx',
		);
		expect(planFor(sqlite, 'SELECT COUNT(*) AS count FROM share_links WHERE revoked_at IS NULL')).toContain(
			'USING COVERING INDEX share_links_revoked_idx',
		);
		expect(planFor(sqlite, "SELECT id FROM node_join_tokens WHERE used_by_node_id = 'nod_1'")).toContain(
			'USING INDEX node_join_tokens_used_by_node_idx',
		);

		// Part 2: GC, maintenance sweep, and quota hot-path queries
		expect(
			planFor(
				sqlite,
				`SELECT id, object_key FROM releases r WHERE org_id = 'org_1'
				 AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.release_id = r.id AND d.status != 'deleted')`,
			),
		).toContain('USING INDEX deployments_release_idx');
		const snapshotGcPlan = planFor(
			sqlite,
			`DELETE FROM config_snapshots WHERE created_at < 1000
			 AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.config_snapshot_id = config_snapshots.id)`,
		);
		expect(snapshotGcPlan).toContain('USING INDEX config_snapshots_created_idx');
		expect(snapshotGcPlan).toContain('USING COVERING INDEX deployments_config_snapshot_idx');
		expect(
			planFor(
				sqlite,
				"SELECT COUNT(*) AS n FROM job_runs WHERE org_id = 'org_1' AND created_at >= 1000 AND status != 'skipped'",
			),
		).toContain('USING INDEX job_runs_org_created_idx');
		expect(
			planFor(sqlite, "SELECT COUNT(*) AS n FROM pipeline_triggers WHERE org_id = 'org_1' AND created_at >= 1000"),
		).toContain('USING COVERING INDEX pipeline_triggers_org_created_idx');
		expect(
			planFor(sqlite, "DELETE FROM event_deliveries WHERE status != 'pending' AND created_at <= 1000"),
		).toContain('USING INDEX event_deliveries_created_idx');
		expect(planFor(sqlite, 'SELECT id FROM server_error_issues WHERE last_seen_at < 1000')).toContain(
			'USING INDEX server_error_issues_last_seen_idx',
		);
		expect(planFor(sqlite, "DELETE FROM check_daily WHERE day < '2025-01-01'")).toContain(
			'USING INDEX check_daily_day_idx',
		);
		expect(
			planFor(sqlite, "UPDATE access_requests SET status = 'expired' WHERE status = 'pending' AND created_at <= 1000"),
		).toContain('USING INDEX access_requests_status_created_idx');

		sqlite.close();
	});
});

describe('0171 hot-path and revocation indexes (EXPLAIN QUERY PLAN, D514)', () => {
	const planFor = (sqlite: Database, sql: string): string =>
		sqlite
			.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
			.all()
			.map((row) => row.detail)
			.join(' ; ');

	test('GC, error retention, revocation and sorted list/log queries use 0171 indexes without temp B-trees', () => {
		const sqlite = new Database(':memory:', { create: true, strict: true });
		migrate(sqlite);

		// Release object-key GC and app-error retention sweeps
		expect(planFor(sqlite, "SELECT id FROM releases WHERE object_key = 'releases/sha1' LIMIT 1")).toContain(
			'USING INDEX releases_object_key_idx',
		);
		expect(planFor(sqlite, 'SELECT id FROM app_error_issues WHERE last_seen_at < 1000')).toContain(
			'USING INDEX app_error_issues_last_seen_idx',
		);

		// AccessService.revocations() partial indexes
		expect(
			planFor(
				sqlite,
				'SELECT id, revoked_at AS revokedAt FROM share_redemptions WHERE revoked_at IS NOT NULL AND expires_at > 1000',
			),
		).toContain('USING INDEX share_redemptions_revoked_expires_idx');
		expect(
			planFor(
				sqlite,
				'SELECT id, revoked_at AS revokedAt FROM share_links WHERE revoked_at IS NOT NULL AND revoked_at + session_ttl_seconds * 1000 > 1000',
			),
		).toContain('USING INDEX share_links_revoked_active_idx');

		// Lite-mode Logs Explorer search and per-org age prune
		const logSearchPlan = planFor(
			sqlite,
			"SELECT seq, ts, body FROM log_records WHERE org_id = 'org_1' AND ts >= 1000 AND ts <= 2000 ORDER BY ts DESC, seq DESC LIMIT 200",
		);
		expect(logSearchPlan).toContain('USING INDEX log_records_org_ts_idx');
		expect(logSearchPlan).not.toContain('TEMP B-TREE');
		expect(planFor(sqlite, "DELETE FROM log_records WHERE org_id = 'org_1' AND ts < 1000")).toContain(
			'USING INDEX log_records_org_ts_idx',
		);

		// AuditService.page sorted pagination
		const auditPlan = planFor(
			sqlite,
			"SELECT * FROM audit_log WHERE org_id = 'org_1' ORDER BY created_at DESC, id DESC LIMIT 51",
		);
		expect(auditPlan).toContain('USING INDEX audit_org_created_idx');
		expect(auditPlan).not.toContain('TEMP B-TREE');

		// DeploymentService.list and listForProjects sorted access
		const depListPlan = planFor(
			sqlite,
			"SELECT id FROM deployments WHERE project_id = 'proj_1' AND status != 'deleted' ORDER BY created_at DESC, id DESC LIMIT 51",
		);
		expect(depListPlan).toContain('USING INDEX deployments_project_created_idx');
		expect(depListPlan).not.toContain('TEMP B-TREE');
		const depBatchPlan = planFor(
			sqlite,
			`WITH ranked AS (
				SELECT id, project_id, created_at, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY created_at DESC) AS _rn
				FROM deployments WHERE project_id IN ('proj_1', 'proj_2') AND status != 'deleted'
			) SELECT * FROM ranked WHERE _rn <= 10 ORDER BY created_at DESC LIMIT 20`,
		);
		expect(depBatchPlan).toContain('USING INDEX deployments_project_created_idx');
		expect(depBatchPlan).not.toContain('USE TEMP B-TREE FOR LAST TERM OF ORDER BY');

		// BuildService.list and listForProjects sorted access
		const buildListPlan = planFor(
			sqlite,
			"SELECT id FROM builds WHERE project_id = 'proj_1' ORDER BY created_at DESC, id DESC LIMIT 51",
		);
		expect(buildListPlan).toContain('USING COVERING INDEX builds_project_created_idx');
		expect(buildListPlan).not.toContain('TEMP B-TREE');
		const buildBatchPlan = planFor(
			sqlite,
			`WITH ranked AS (
				SELECT id, project_id, created_at, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY created_at DESC) AS _rn
				FROM builds WHERE project_id IN ('proj_1', 'proj_2')
			) SELECT * FROM ranked WHERE _rn <= 10 ORDER BY created_at DESC LIMIT 20`,
		);
		expect(buildBatchPlan).toContain('USING COVERING INDEX builds_project_created_idx');
		expect(buildBatchPlan).not.toContain('USE TEMP B-TREE FOR LAST TERM OF ORDER BY');

		sqlite.close();
	});
});
