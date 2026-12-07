import { describe, expect, test } from 'bun:test';
import { AI_SERVER_UNIT_REVISION } from '@yoal/contracts';
import { AI_SERVER_UNIT_REVISION as HELPER_AI_SERVER_UNIT_REVISION } from '../../helper/src/units.ts';
import { workloadFingerprint } from './runtime.ts';

describe('AI server unit revision', () => {
	test('the helper renders the template revision the agent fingerprints', () => {
		// A mismatch means a template change would not reach running servers (or would restart
		// them for nothing): bump both copies together.
		expect(HELPER_AI_SERVER_UNIT_REVISION).toBe(AI_SERVER_UNIT_REVISION);
	});

	test('the fingerprint of an AI server carries the revision, so a template change re-applies it', () => {
		const workload = {
			id: 'ais_0123456789abcdef',
			env: {},
			secrets: [],
			aiServer: {
				engine: 'yoal-tasks',
				engineVersion: '0.1',
				modelName: 'kokoro-82m',
				manifestHash: 'e'.repeat(64),
				containerPort: 8000,
				readinessPath: '/healthz',
				args: [],
				engineEnv: {},
			},
		} as unknown as Parameters<typeof workloadFingerprint>[0];
		const fingerprint = JSON.parse(workloadFingerprint(workload));
		expect(fingerprint.aiServer.unitRevision).toBe(AI_SERVER_UNIT_REVISION);
		// Apps without an aiServer block keep their fingerprints (no restart on upgrade).
		const app = { ...workload, aiServer: undefined };
		expect(JSON.parse(workloadFingerprint(app)).aiServer).toBeUndefined();
	});
});
