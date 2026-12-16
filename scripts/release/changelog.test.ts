import { describe, expect, test } from 'bun:test';
import { collectReleases, githubUrl, groupCommits, parseSubject, releaseTags, renderChangelog } from './changelog.ts';

describe('parseSubject', () => {
	test('conventional subjects', () => {
		expect(parseSubject('feat(install): a --check mode')).toEqual({
			type: 'feat',
			scope: 'install',
			breaking: false,
			description: 'a --check mode',
		});
		expect(parseSubject('fix!: drop the old path').breaking).toBe(true);
		expect(parseSubject('new nav')).toEqual({ type: 'other', scope: null, breaking: false, description: 'new nav' });
	});
});

describe('groupCommits', () => {
	test('orders groups, prefixes scopes and lists breaking changes first', () => {
		const groups = groupCommits([
			{ sha: 'aaaaaaaaaa', subject: 'fix(agent): restart cleanly', date: '' },
			{ sha: 'bbbbbbbbbb', subject: 'feat!: new config format', date: '' },
			{ sha: 'cccccccccc', subject: 'test: more cases', date: '' },
		]);
		expect(groups.map((group) => group.title)).toEqual(['Breaking changes', 'Features', 'Fixes', 'Other changes']);
		expect(groups[2]!.lines).toEqual(['- **agent:** restart cleanly (aaaaaaaa)']);
	});
});

describe('releaseTags', () => {
	test('platform semver tags only, oldest first', () => {
		expect(releaseTags(['v0.10.0', 'cli-v0.2.0', 'v0.9.1', 'v0.10.0-rc.1', 'nightly'])).toEqual([
			'v0.9.1',
			'v0.10.0-rc.1',
			'v0.10.0',
		]);
	});
});

describe('collectReleases and renderChangelog', () => {
	const git = (args: string[]): string => {
		const key = args.join(' ');
		if (key === 'tag --list') return 'v0.1.0\nv0.2.0\ncli-v1.0.0\n';
		if (key === 'log -1 --format=%as v0.1.0') return '2026-11-01\n';
		if (key === 'log -1 --format=%as v0.2.0') return '2026-12-01\n';
		if (key.endsWith(' v0.1.0')) return 'a1\x1ffeat: first\x1f2026-11-01\n';
		if (key.endsWith(' v0.1.0..v0.2.0')) return 'b2\x1ffix(cli): second\x1f2026-12-01\n';
		if (key.endsWith(' v0.2.0..HEAD')) return 'c3\x1fdocs: third\x1f2026-12-02\n';
		throw new Error(`unexpected git ${key}`);
	};

	test('newest first, with each tag\'s own commits', () => {
		const releases = collectReleases(git);
		expect(releases.map((release) => [release.tag, release.commits.map((commit) => commit.sha)])).toEqual([
			['v0.2.0', ['b2']],
			['v0.1.0', ['a1']],
		]);
		expect(collectReleases(git, { unreleased: true })[0]).toMatchObject({ tag: null, commits: [{ sha: 'c3' }] });
	});

	test('renders linked headings and grouped entries', () => {
		const text = renderChangelog(collectReleases(git), 'https://github.com/o/r');
		expect(text).toContain('## [0.2.0](https://github.com/o/r/releases/tag/v0.2.0) (2026-12-01)');
		expect(text).toContain('### Fixes\n\n- **cli:** second (b2)');
		expect(text.indexOf('0.2.0')).toBeLessThan(text.indexOf('## [0.1.0]'));
		expect(text.endsWith('\n')).toBe(true);
	});
});

test('githubUrl', () => {
	expect(githubUrl('git@github.com:KieranHolroyd/yoal.git\n')).toBe('https://github.com/KieranHolroyd/yoal');
	expect(githubUrl('https://github.com/o/r')).toBe('https://github.com/o/r');
	expect(githubUrl('https://gitlab.com/o/r.git')).toBeUndefined();
});
