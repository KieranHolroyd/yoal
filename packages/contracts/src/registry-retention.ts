import * as z from 'zod';

/**
 * Registry retention (D395, D396). The platform sets `keepTags` (newest N per repository), an
 * optional `keepDays` and ordered tag rules; a repository may override any of them. One pure
 * planner decides what a prune deletes and what the dry-run preview shows, so the two never
 * disagree. Deployment pins, digests a deployment uses, in-use tags and `latest` are never deleted.
 */

/** Tag globs: `*` any run, `?` one character. Tags are `[A-Za-z0-9_.-]`, so nothing else is needed. */
export const registryTagGlobSchema = z
	.string()
	.trim()
	.regex(/^[A-Za-z0-9_.*?-]{1,128}$/, 'Use a tag pattern of letters, digits, . _ - and the wildcards * and ?');

export const registryRetentionRuleSchema = z
	.object({
		/** Tag glob, `pr-*`. The first rule that matches a tag decides for it. */
		pattern: registryTagGlobSchema,
		/**
		 * `keep`: keep matching tags for `days` (null: forever), even past `keepTags`/`keepDays`.
		 * `expire`: delete matching tags older than `days`, even among the newest `keepTags`.
		 */
		action: z.enum(['keep', 'expire']),
		days: z.number().int().min(1).max(3650).nullable().default(null),
	})
	.strict()
	.refine((rule) => rule.action === 'keep' || rule.days !== null, { message: 'An expire rule needs a number of days', path: ['days'] });
export type RegistryRetentionRule = z.infer<typeof registryRetentionRuleSchema>;

export const REGISTRY_RETENTION_MAX_RULES = 20;

/** A repository's override: every field absent falls back to the platform setting. */
export const registryRepositoryRetentionSchema = z
	.object({
		keepTags: z.number().int().min(1).max(1000).optional(),
		/** Null: the platform's `keepDays`, else the registry retention policy. */
		keepDays: z.number().int().min(1).max(3650).nullable().optional(),
		/** Checked before the platform's rules. */
		rules: z.array(registryRetentionRuleSchema).max(REGISTRY_RETENTION_MAX_RULES).optional(),
	})
	.strict();
export type RegistryRepositoryRetention = z.infer<typeof registryRepositoryRetentionSchema>;

export const registryRepositoryRetentionUpdateSchema = z
	.object({
		repository: z.string().min(3).max(255),
		/** Null removes the override. */
		retention: registryRepositoryRetentionSchema.nullable(),
	})
	.strict();

export interface RegistryRetention {
	keepTags: number;
	/** Tags younger than this are kept; null uses the platform's registry retention policy days. */
	keepDays: number | null;
	rules: RegistryRetentionRule[];
}

/** The policy one repository follows: its override's fields, then the platform's; its rules first. */
export function effectiveRetention(platform: RegistryRetention, override: RegistryRepositoryRetention | null | undefined): RegistryRetention {
	return {
		keepTags: override?.keepTags ?? platform.keepTags,
		keepDays: override?.keepDays ?? platform.keepDays,
		rules: [...(override?.rules ?? []), ...platform.rules].slice(0, REGISTRY_RETENTION_MAX_RULES * 2),
	};
}

/** `pr-*` → `^pr-.*$`. Safe for zot (RE2) and JS: every other character is literal-safe already. */
export function registryGlobToRegExp(pattern: string): string {
	return `^${pattern.replace(/\./g, '\\.').replace(/\*/g, '.*').replace(/\?/g, '.')}$`;
}

export function registryGlobMatches(pattern: string, tag: string): boolean {
	return new RegExp(registryGlobToRegExp(pattern)).test(tag);
}

/** `expire pr-* 14` / `keep release-*` / `keep nightly-* 7`, one per line, for forms and the CLI. */
export function parseRetentionRules(text: string): { rules: RegistryRetentionRule[]; error: string | null } {
	const rules: RegistryRetentionRule[] = [];
	for (const [index, raw] of text.split(/\r?\n/).entries()) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) continue;
		const [action, pattern, days, ...rest] = line.split(/\s+/);
		const parsed = registryRetentionRuleSchema.safeParse({
			action,
			pattern,
			days: days === undefined || days === 'forever' ? null : Number(days),
		});
		if (rest.length || !parsed.success)
			return { rules, error: `Line ${index + 1}: use "keep <pattern> [days]" or "expire <pattern> <days>"${parsed.success ? '' : ` (${parsed.error.issues[0]?.message})`}.` };
		rules.push(parsed.data);
	}
	if (rules.length > REGISTRY_RETENTION_MAX_RULES) return { rules, error: `At most ${REGISTRY_RETENTION_MAX_RULES} rules.` };
	return { rules, error: null };
}

export function formatRetentionRules(rules: readonly RegistryRetentionRule[]): string {
	return rules.map((rule) => `${rule.action} ${rule.pattern}${rule.days === null ? '' : ` ${rule.days}`}`).join('\n');
}

// ---------------------------------------------------------------- planner

export interface RetentionTag {
	tag: string;
	digest: string | null;
	createdAt: number | null;
	bytes: number;
}

export type RetentionReason =
	| 'protected' // latest, in use by a workload, or its digest is deployed
	| 'shared_manifest' // same digest as a kept tag: deleting it could remove the kept one
	| 'unknown_age'
	| 'keep_rule'
	| 'newest'
	| 'younger'
	| 'expire_rule'
	| 'older';

export interface RetentionDecision extends RetentionTag {
	delete: boolean;
	reason: RetentionReason;
	/** The rule that decided, `expire pr-* 14`. */
	rule: string | null;
}

export interface RetentionPlanInput {
	tags: readonly RetentionTag[];
	retention: RegistryRetention;
	now: number;
	/** Used when `retention.keepDays` is null (the platform policy's `registryRetentionDays`). */
	defaultKeepDays: number;
	/** Tags a live workload names. */
	inUseTags?: ReadonlySet<string>;
	/** Digests a deployment pins or a workload runs: never deleted (D396). */
	protectedDigests?: ReadonlySet<string>;
}

const DAY_MS = 86_400_000;

/** Decide every tag. Pure: the prune, its apply-time re-check and the preview all call this. */
export function planRegistryRetention(input: RetentionPlanInput): RetentionDecision[] {
	const { retention, now } = input;
	const keepDays = retention.keepDays ?? input.defaultKeepDays;
	const inUse = input.inUseTags ?? new Set<string>();
	const deployed = input.protectedDigests ?? new Set<string>();
	const newest = new Set(
		[...input.tags]
			.sort((a, b) => (b.createdAt ?? Number.NEGATIVE_INFINITY) - (a.createdAt ?? Number.NEGATIVE_INFINITY))
			.slice(0, Math.max(0, retention.keepTags))
			.map((tag) => tag.tag),
	);
	const label = (rule: RegistryRetentionRule) => `${rule.action} ${rule.pattern}${rule.days === null ? '' : ` ${rule.days}`}`;
	const decisions = input.tags.map((tag): RetentionDecision => {
		const keep = (reason: RetentionReason, rule: string | null = null): RetentionDecision => ({ ...tag, delete: false, reason, rule });
		if (tag.tag === 'latest' || inUse.has(tag.tag) || (tag.digest !== null && deployed.has(tag.digest))) return keep('protected');
		if (tag.createdAt === null || !tag.digest) return keep('unknown_age');
		const age = now - tag.createdAt;
		const rule = retention.rules.find((entry) => registryGlobMatches(entry.pattern, tag.tag));
		if (rule?.action === 'keep' && (rule.days === null || age < rule.days * DAY_MS)) return keep('keep_rule', label(rule));
		if (rule?.action === 'expire' && rule.days !== null && age >= rule.days * DAY_MS)
			return { ...tag, delete: true, reason: 'expire_rule', rule: label(rule) };
		if (newest.has(tag.tag)) return keep('newest');
		if (age < keepDays * DAY_MS) return keep('younger');
		return { ...tag, delete: true, reason: 'older', rule: null };
	});
	// A tag pointing at the same manifest as a kept tag stays: deleting it by tag could take the kept one.
	const keptDigests = new Set(decisions.filter((entry) => !entry.delete && entry.digest).map((entry) => entry.digest!));
	return decisions.map((entry) => (entry.delete && keptDigests.has(entry.digest!) ? { ...entry, delete: false, reason: 'shared_manifest' } : entry));
}

/**
 * The extra zot `keepTags` criteria (helper renderZotConfig). zot keeps the union of its rules, so
 * this only ever keeps more than Yoal's plan: the largest count and days any repository uses, and
 * every keep rule. Expire rules are Yoal's alone; zot never deletes because of them.
 */
export function zotRetentionFloor(platform: RegistryRetention, overrides: readonly RegistryRepositoryRetention[]): {
	keepTags: number;
	keepDays: number | null;
	keep: Array<{ pattern: string; days: number | null }>;
} {
	const counts = [platform.keepTags, ...overrides.map((entry) => entry.keepTags ?? 0)];
	const days = [platform.keepDays, ...overrides.map((entry) => entry.keepDays ?? null)].filter((value): value is number => value !== null);
	const keep = new Map<string, number | null>();
	for (const rule of [...platform.rules, ...overrides.flatMap((entry) => entry.rules ?? [])]) {
		if (rule.action !== 'keep') continue;
		const pattern = registryGlobToRegExp(rule.pattern);
		const previous = keep.get(pattern);
		keep.set(pattern, previous === undefined ? rule.days : previous === null || rule.days === null ? null : Math.max(previous, rule.days));
	}
	return {
		keepTags: Math.min(1000, Math.max(...counts)),
		keepDays: days.length ? Math.max(...days) : null,
		keep: [...keep].map(([pattern, value]) => ({ pattern, days: value })).slice(0, 40),
	};
}
