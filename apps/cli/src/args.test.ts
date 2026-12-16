import { describe, expect, test } from 'bun:test';
import { parseArgs } from './args.ts';

const spec = {
	spa: { type: 'boolean', default: true },
	wait: { type: 'boolean', default: false },
} as const;

describe('parseArgs negated booleans', () => {
	test('--no-flag negates', () => {
		expect(parseArgs(['--no-spa'], spec).boolean('spa')).toBe(false);
	});

	test('--flag sets true', () => {
		expect(parseArgs(['--wait'], spec).boolean('wait')).toBe(true);
	});

	test('--no-flag=true negates to false', () => {
		expect(parseArgs(['--no-spa=true'], spec).boolean('spa')).toBe(false);
	});

	test('--no-flag=false negates to true', () => {
		expect(parseArgs(['--no-wait=false'], spec).boolean('wait')).toBe(true);
	});

	test('--flag=false sets false', () => {
		expect(parseArgs(['--spa=false'], spec).boolean('spa')).toBe(false);
	});
});
