import { describe, expect, test } from 'bun:test';
import { parseSecretsFile } from './config-import.ts';

describe('parseSecretsFile', () => {
	test('reads NAME=value and project/NAME=value lines', () => {
		const text = [
			'# comment',
			'',
			'STRIPE_KEY=sk_live_1',
			'export SENTRY_DSN = https://x@y/1',
			'cairn/BETTER_AUTH_SECRET="multi\\nline \\"quoted\\""',
			"cutcraft/RUNPOD_API_KEY='single # not a comment'",
			'EMPTY=',
		].join('\n');
		expect(parseSecretsFile(text)).toEqual({
			STRIPE_KEY: 'sk_live_1',
			SENTRY_DSN: 'https://x@y/1',
			'cairn/BETTER_AUTH_SECRET': 'multi\nline "quoted"',
			'cutcraft/RUNPOD_API_KEY': 'single # not a comment',
			EMPTY: '',
		});
	});
});
