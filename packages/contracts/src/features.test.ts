import { describe, expect, test } from 'bun:test';
import {
	DEFAULT_FEATURES,
	FEATURE_FLAGS,
	FEATURE_FLAG_NAMES,
	OPT_IN_FEATURES,
} from './features.ts';

describe('feature registry', () => {
	test('registers every known flag with a description and area', () => {
		expect(FEATURE_FLAG_NAMES).toEqual([
			'FUNCTIONS',
			'BROKERS',
			'AI',
			'KUBERNETES',
			'PLATFORM_LOGS',
			'EMAIL',
			'BACKUPS_RESTORE',
			'PITR',
			'OBJECT_BROWSER',
			'POOLER',
			'DB_STUDIO',
			'COMPOSE',
			'CLOUD_SHELL',
			'CONTAINER_CONSOLE',
			'DB_TLS',
			'DB_PUBLIC_ACCESS',
			'DB_PUBLIC_ANYWHERE',
			'ORG_NETWORKS',
			'MULTI_NODE_REPLICAS',
			'WORKLOAD_MOVES',
			'SERVICE_ENDPOINTS',
			'APP_VOLUMES',
			'JOBS',
			'CRON',
			'PREVIEW_DATA',
			'AGENT_DATA_WRITE',
			'QUOTAS',
			'UPGRADE_ROLLBACK',
			'BLUEPRINTS',
			'MEDIA',
			'DB_AUTO_PROMOTE',
			'ENDPOINTS_GATEWAY',
			'RELEASE_PHASE',
			'OBJECT_STORE_AZURE',
			'OBJECT_STORE_GCS',
			'INGRESS_SET',
			'SHARED_CERTIFICATES',
			'CONTROL_STANDBY',
			'SYNC_REPLICA',
			'PITR_REWIND',
			'STEERING',
			'SLO_OBJECTS',
			'EXTERNAL_PROBER',
			'REGIONS',
			'LOG_INDEX',
			'EDGE_REQUEST_LOGS',
			'OTLP_LOGS',
			'DISK_POOLS',
			'AGENT_DATAPLANE'
		]);
		for (const name of FEATURE_FLAG_NAMES) {
			expect(FEATURE_FLAGS[name].name).toBe(name);
			expect(FEATURE_FLAGS[name].description.length).toBeGreaterThan(10);
			expect(FEATURE_FLAGS[name].area).toBeTruthy();
			expect(DEFAULT_FEATURES[name]).toBe(FEATURE_FLAGS[name].default);
		}
	});

	test('every flag defaults on (each is a kill switch) except the listed opt-in flags', () => {
		for (const name of FEATURE_FLAG_NAMES) expect(DEFAULT_FEATURES[name]).toBe(!OPT_IN_FEATURES.has(name));
	});
});
