import { describe, expect, test } from 'bun:test';
import { parseRegistryProfile, renderZotConfig, RegistryValidationError } from './registry.ts';

/** zot's keep floor (D395): the union of Yoal's keep criteria, validated before it reaches zot. */
const base = {
	engine: 'zot',
	version: '2.1.23',
	service: 'registry.example.com',
	realm: 'https://control.example.com/api/registry/token',
	keepTags: 20,
};

function keepTags(profile: Record<string, unknown>) {
	const config = JSON.parse(renderZotConfig(parseRegistryProfile(profile), null)) as {
		storage: { retention: { policies: Array<{ keepTags: unknown[] }> } };
	};
	return config.storage.retention.policies[0]!.keepTags;
}

describe('registry retention in zot', () => {
	test('without rules zot keeps pins and the newest tags, as before', () => {
		expect(keepTags(base)).toEqual([{ patterns: ['^yoal-d-.*'] }, { mostRecentlyPushedCount: 20 }]);
	});

	test('keepDays and keep rules widen what zot keeps', () => {
		expect(
			keepTags({
				...base,
				retention: {
					keepDays: 30,
					keep: [
						{ pattern: '^release-.*$', days: null },
						{ pattern: '^nightly-.*$', days: 7 },
					],
				},
			}),
		).toEqual([
			{ patterns: ['^yoal-d-.*'] },
			{ mostRecentlyPushedCount: 20 },
			{ pushedWithinLastNrDays: 30 },
			{ patterns: ['^release-.*$'] },
			{ patterns: ['^nightly-.*$'], pushedWithinLastNrDays: 7 },
		]);
	});

	test('anything but an anchored tag regex or sane days is refused', () => {
		for (const retention of [
			{ keepDays: 0, keep: [] },
			{ keepDays: null, keep: [{ pattern: 'release-*', days: null }] },
			{ keepDays: null, keep: [{ pattern: '^(a|b)$', days: null }] },
			{ keepDays: null, keep: 'all' },
		])
			expect(() => parseRegistryProfile({ ...base, retention })).toThrow(RegistryValidationError);
	});
});
