import { describe, expect, test } from 'bun:test';
import { releaseCommandSpecSchema } from './index.ts';

/**
 * HA Wave 1 foundation (docs/build-plan/archive/HA-WAVE-1.md): every new contract parses old data
 * unchanged, and every new field is refused while its flag is off.
 */

describe('workload spec (H25)', () => {
	test('a release command is argv, never a shell string', () => {
		expect(releaseCommandSpecSchema.safeParse({ command: 'bun run migrate && rm -rf /' }).success).toBe(false);
		expect(releaseCommandSpecSchema.safeParse({ command: ['sh', 'line\nbreak'] }).success).toBe(false);
		expect(releaseCommandSpecSchema.safeParse({ command: [] }).success).toBe(false);
		expect(releaseCommandSpecSchema.safeParse({ command: ['bun', 'migrate'], shell: true }).success).toBe(false);
	});
});
