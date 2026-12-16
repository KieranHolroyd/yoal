#!/usr/bin/env bun
/**
 * Generate CHANGELOG.md from the release tags and the commits between them (D326).
 *
 *   bun scripts/release/changelog.ts                 # rewrite CHANGELOG.md
 *   bun scripts/release/changelog.ts --stdout        # print it instead
 *   bun scripts/release/changelog.ts --unreleased    # also list commits after the newest tag
 *   bun scripts/release/changelog.ts --check         # exit 1 when CHANGELOG.md is out of date
 *
 * Platform releases are tagged `v<semver>` (the CLI's `cli-v*` tags are left out). Each section
 * lists the non-merge commits since the previous tag, grouped by their Conventional Commits type.
 * The file is generated: edit commit messages, not the file. Without `--unreleased` the output
 * only changes when a tag is added, so it does not go stale with every commit.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compareSemver, parseSemver } from '../../packages/contracts/src/semver.ts';

export interface Commit {
	sha: string;
	subject: string;
	date: string;
}

export interface Release {
	/** `v0.20.1`, or null for the unreleased commits after the newest tag. */
	tag: string | null;
	date: string;
	commits: Commit[];
}

export interface ParsedSubject {
	type: string;
	scope: string | null;
	breaking: boolean;
	description: string;
}

const CONVENTIONAL = /^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?(?<bang>!)?:\s+(?<description>.+)$/;

/** `feat(cli)!: drop x` → its parts; anything else is an untyped change. */
export function parseSubject(subject: string): ParsedSubject {
	const match = CONVENTIONAL.exec(subject.trim());
	if (!match?.groups) return { type: 'other', scope: null, breaking: false, description: subject.trim() };
	return {
		type: match.groups.type!,
		scope: match.groups.scope ?? null,
		breaking: Boolean(match.groups.bang),
		description: match.groups.description!.trim(),
	};
}

/** Section order and titles. Every other type lands in "Other changes". */
const GROUPS: Array<{ title: string; types: string[] }> = [
	{ title: 'Features', types: ['feat'] },
	{ title: 'Fixes', types: ['fix'] },
	{ title: 'Performance', types: ['perf'] },
	{ title: 'Documentation', types: ['docs'] },
];
const OTHER = 'Other changes';

export function groupCommits(commits: readonly Commit[]): Array<{ title: string; lines: string[] }> {
	const buckets = new Map<string, string[]>();
	const breaking: string[] = [];
	for (const commit of commits) {
		const parsed = parseSubject(commit.subject);
		const scope = parsed.scope ? `**${parsed.scope}:** ` : '';
		const line = `- ${scope}${parsed.description} (${commit.sha.slice(0, 8)})`;
		const title = GROUPS.find((group) => group.types.includes(parsed.type))?.title ?? OTHER;
		buckets.set(title, [...(buckets.get(title) ?? []), line]);
		if (parsed.breaking) breaking.push(line);
	}
	const ordered = [...GROUPS.map((group) => group.title), OTHER]
		.filter((title) => buckets.has(title))
		.map((title) => ({ title, lines: buckets.get(title)! }));
	return breaking.length ? [{ title: 'Breaking changes', lines: breaking }, ...ordered] : ordered;
}

export function renderChangelog(releases: readonly Release[], repoUrl?: string): string {
	const out = [
		'# Changelog',
		'',
		'Generated from the release tags and the commits between them by',
		'`bun run changelog` (`scripts/release/changelog.ts`). Do not edit by hand.',
		'',
	];
	for (const release of releases) {
		const heading = release.tag
			? repoUrl
				? `[${release.tag.replace(/^v/, '')}](${repoUrl}/releases/tag/${release.tag})`
				: release.tag.replace(/^v/, '')
			: 'Unreleased';
		out.push(`## ${heading}${release.date ? ` (${release.date})` : ''}`, '');
		const groups = groupCommits(release.commits);
		if (!groups.length) out.push('No changes.', '');
		for (const group of groups) out.push(`### ${group.title}`, '', ...group.lines, '');
	}
	return `${out.join('\n').trimEnd()}\n`;
}

/** Platform tags (`v` + semver), oldest first. */
export function releaseTags(tags: readonly string[]): string[] {
	return tags
		.filter((tag) => /^v\d/.test(tag) && parseSemver(tag.slice(1)))
		.sort((a, b) => compareSemver(a.slice(1), b.slice(1)));
}

type Git = (args: string[]) => string;

function realGit(cwd: string): Git {
	return (args) => {
		const result = Bun.spawnSync({ cmd: ['git', ...args], cwd, stdout: 'pipe', stderr: 'pipe' });
		if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString().trim()}`);
		return result.stdout.toString();
	};
}

function commitsBetween(git: Git, from: string | null, to: string): Commit[] {
	const range = from ? `${from}..${to}` : to;
	return git(['log', '--no-merges', '--format=%H%x1f%s%x1f%as', range])
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const [sha = '', subject = '', date = ''] = line.split('\x1f');
			return { sha, subject, date };
		});
}

/** Releases newest first, each with the commits since the previous tag. */
export function collectReleases(git: Git, options: { unreleased?: boolean } = {}): Release[] {
	const tags = releaseTags(git(['tag', '--list']).split('\n').filter(Boolean));
	const releases: Release[] = [];
	tags.forEach((tag, index) => {
		const previous = index > 0 ? tags[index - 1]! : null;
		const date = git(['log', '-1', '--format=%as', tag]).trim();
		releases.push({ tag, date, commits: commitsBetween(git, previous, tag) });
	});
	if (options.unreleased) {
		const newest = tags.at(-1) ?? null;
		const commits = commitsBetween(git, newest, 'HEAD');
		if (commits.length) releases.push({ tag: null, date: '', commits });
	}
	return releases.reverse();
}

/** `https://github.com/owner/repo` from the origin remote, if it is on GitHub. */
export function githubUrl(remote: string): string | undefined {
	const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\s*$/.exec(remote.trim());
	return match ? `https://github.com/${match[1]}/${match[2]}` : undefined;
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const root = resolve(import.meta.dir, '../..');
	const git = realGit(root);
	let remote = '';
	try {
		remote = git(['remote', 'get-url', 'origin']);
	} catch {
		// No origin: headings without links.
	}
	const text = renderChangelog(collectReleases(git, { unreleased: args.includes('--unreleased') }), githubUrl(remote));
	const file = join(root, 'CHANGELOG.md');
	if (args.includes('--stdout')) {
		process.stdout.write(text);
	} else if (args.includes('--check')) {
		let current = '';
		try {
			current = readFileSync(file, 'utf8');
		} catch {
			// Missing counts as out of date.
		}
		if (current !== text) {
			console.error('CHANGELOG.md is out of date: run `bun run changelog`.');
			process.exit(1);
		}
		console.log('CHANGELOG.md is up to date.');
	} else {
		writeFileSync(file, text);
		console.log(`wrote ${file}`);
	}
}
