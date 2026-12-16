import { describe, expect, test } from 'bun:test';
import { parseArgs } from './args.ts';
import { UsageError } from './errors.ts';
import { definitionFlagSpec, policiesFromArgs } from './cron.ts';

const options = { mode: 'create' as const, readFile: () => { throw new Error('unused'); } };

describe('cron whole-number flags', () => {
	test('--retries takes a whole number', () => {
		const args = parseArgs(['--retries', '2'], definitionFlagSpec);
		expect(policiesFromArgs(args, options)).toMatchObject({ maxRetries: 2 });
	});

	test('--retries with an empty or whitespace value is rejected, not read as 0', () => {
		expect(() => policiesFromArgs(parseArgs(['--retries', ''], definitionFlagSpec), options)).toThrow(UsageError);
		expect(() => policiesFromArgs(parseArgs(['--retries', '  '], definitionFlagSpec), options)).toThrow(UsageError);
	});

	test('--pause-after with an empty value is rejected', () => {
		expect(() => policiesFromArgs(parseArgs(['--pause-after', ''], definitionFlagSpec), options)).toThrow(UsageError);
	});
});
