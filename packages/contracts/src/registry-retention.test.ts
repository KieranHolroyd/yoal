import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	effectiveRetention,
	formatRetentionRules,
	parseRetentionRules,
	planRegistryRetention,
	registryGlobMatches,
	zotRetentionFloor,
	type RegistryRetention,
	type RetentionTag,
} from './registry-retention.ts';

const NOW = Date.parse('2026-12-16T00:00:00Z');
const raw = JSON.parse(readFileSync(join(import.meta.dir, '..', 'fixtures', 'registry-retention', 'tags.json'), 'utf8')) as Array<
	Omit<RetentionTag, 'createdAt'> & { createdAt: string | null }
>;
const TAGS: RetentionTag[] = raw.map((tag) => ({ ...tag, createdAt: tag.createdAt === null ? null : Date.parse(tag.createdAt) }));

function plan(retention: Partial<RegistryRetention>) {
	const decisions = planRegistryRetention({
		tags: TAGS,
		retention: { keepTags: 3, keepDays: null, rules: [], ...retention },
		now: NOW,
		defaultKeepDays: 90,
		inUseTags: new Set(['running']),
		protectedDigests: new Set(['sha256:j0']),
	});
	return Object.fromEntries(decisions.map((entry) => [entry.tag, entry.delete ? `delete:${entry.reason}` : `keep:${entry.reason}`]));
}

describe('planRegistryRetention (D395, D396)', () => {
	test('keepTags and the default age keep the newest and young tags', () => {
		const result = plan({});
		expect(result).toMatchObject({
			latest: 'keep:protected',
			'v1.4.0': 'keep:newest',
			'pr-12': 'keep:newest',
			'pr-11': 'keep:younger',
			'v1.3.0': 'keep:younger',
			'v1.2.0': 'keep:shared_manifest', // same digest as pr-10, which is young
			'v1.1.0': 'delete:older',
			'release-2025': 'delete:older',
			mystery: 'keep:unknown_age',
			running: 'keep:protected',
			deployed: 'keep:protected',
		});
	});

	test('an expire rule deletes old matching tags even among the newest', () => {
		const result = plan({ keepTags: 50, rules: [{ pattern: 'pr-*', action: 'expire', days: 14 }] });
		expect(result['pr-12']).toBe('keep:newest');
		expect(result['pr-11']).toBe('delete:expire_rule');
		// pr-10 shares its digest with v1.2.0, which keepTags 50 keeps.
		expect(result['pr-10']).toBe('keep:shared_manifest');
		expect(result['v1.1.0']).toBe('keep:newest');
	});

	test('a keep rule outlives keepTags and keepDays; deployed digests never go', () => {
		const result = plan({ keepTags: 1, keepDays: 7, rules: [{ pattern: 'release-*', action: 'keep', days: null }] });
		expect(result['release-2025']).toBe('keep:keep_rule');
		expect(result['deployed']).toBe('keep:protected');
		expect(result['v1.3.0']).toBe('delete:older');
		const expireEverything = plan({ keepTags: 1, rules: [{ pattern: '*', action: 'expire', days: 1 }] });
		expect(expireEverything['deployed']).toBe('keep:protected');
		expect(expireEverything['running']).toBe('keep:protected');
		expect(expireEverything['latest']).toBe('keep:protected');
		expect(expireEverything['v1.4.0']).toBe('keep:shared_manifest');
	});

	test('the first matching rule decides', () => {
		const result = plan({
			keepTags: 1,
			rules: [
				{ pattern: 'pr-1?', action: 'keep', days: null },
				{ pattern: 'pr-*', action: 'expire', days: 1 },
			],
		});
		expect(result['pr-11']).toBe('keep:keep_rule');
	});
});

describe('overrides and rules', () => {
	const platform: RegistryRetention = { keepTags: 20, keepDays: null, rules: [{ pattern: 'pr-*', action: 'expire', days: 14 }] };

	test('a repository override wins field by field, its rules first', () => {
		expect(effectiveRetention(platform, { keepTags: 5, rules: [{ pattern: 'pr-keep', action: 'keep', days: null }] })).toEqual({
			keepTags: 5,
			keepDays: null,
			rules: [
				{ pattern: 'pr-keep', action: 'keep', days: null },
				{ pattern: 'pr-*', action: 'expire', days: 14 },
			],
		});
		expect(effectiveRetention(platform, null)).toEqual(platform);
	});

	test('zot gets only keep criteria, the widest any repository uses', () => {
		expect(
			zotRetentionFloor(platform, [{ keepTags: 50, keepDays: 30, rules: [{ pattern: 'v*.*', action: 'keep', days: 365 }] }, { keepDays: 10 }]),
		).toEqual({ keepTags: 50, keepDays: 30, keep: [{ pattern: '^v.*\\..*$', days: 365 }] });
	});

	test('rule lines round-trip, and bad lines say which', () => {
		const parsed = parseRetentionRules('# PR images\nexpire pr-* 14\nkeep release-*\nkeep nightly-* 7\n');
		expect(parsed.error).toBeNull();
		expect(formatRetentionRules(parsed.rules)).toBe('expire pr-* 14\nkeep release-*\nkeep nightly-* 7');
		expect(parseRetentionRules('expire pr-*').error).toContain('Line 1');
		expect(parseRetentionRules('keep ../x').error).toContain('Line 1');
		expect(parseRetentionRules('drop pr-* 3').error).toContain('Line 1');
	});

	test('globs match whole tags only', () => {
		expect(registryGlobMatches('pr-*', 'pr-12')).toBe(true);
		expect(registryGlobMatches('pr-*', 'xpr-12')).toBe(false);
		expect(registryGlobMatches('v1.?', 'v1.2')).toBe(true);
		expect(registryGlobMatches('v1.?', 'v1x2')).toBe(false);
	});
});
