/**
 * Minimal five-field cron parser, shared by backup schedules, the job scheduler and Functions
 * triggers (docs/FUNCTIONS.md §4.10). Supports wildcard, fixed values, ranges, step values and
 * comma lists. Times are UTC, matching every other timestamp Yoal stores.
 *
 * We deliberately do not accept names (`MON`), seconds or macros: the contract already restricts
 * the characters, and a small parser is easier to reason about than a library. The module has no
 * imports at all, so it can run on the agent, in the control plane and in a test alike.
 *
 * Contracts has no `ValidationError`, so the public functions throw a plain `Error` carrying the
 * user-facing message. `@yoal/core` wraps the parser with `parseCronWith` to keep raising its own
 * `ValidationError` with exactly those messages.
 */
export interface CronFields {
	minutes: Set<number>;
	hours: Set<number>;
	days: Set<number>;
	months: Set<number>;
	weekdays: Set<number>;
	/** The day-of-month field starts with `*` (Vixie cron's DOM_STAR). */
	dayWildcard: boolean;
	/** The weekday field starts with `*` (Vixie cron's DOW_STAR). */
	weekdayWildcard: boolean;
}

const LIMITS: ReadonlyArray<{ name: string; min: number; max: number }> = [
	{ name: 'minute', min: 0, max: 59 },
	{ name: 'hour', min: 0, max: 23 },
	{ name: 'day', min: 1, max: 31 },
	{ name: 'month', min: 1, max: 12 },
	{ name: 'weekday', min: 0, max: 6 },
];

const cache = new Map<string, CronFields>();

/** Parse a five-field expression. Throws a plain `Error` with a user-facing message. */
export function parseCron(expression: string): CronFields {
	return parseCronWith(expression, (message) => new Error(message));
}

/**
 * Parse with a caller-supplied error factory, so a package with its own validation error type can
 * raise that type without duplicating the parser (or its messages).
 */
export function parseCronWith(
	expression: string,
	error: (message: string) => Error,
): CronFields {
	const cached = cache.get(expression);
	if (cached) return cached;
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5)
		throw error('Use a five-field cron expression (minute hour day month weekday).');
	const fields: CronFields = {
		minutes: parseField(parts[0]!, LIMITS[0]!, error),
		hours: parseField(parts[1]!, LIMITS[1]!, error),
		days: parseField(parts[2]!, LIMITS[2]!, error),
		months: parseField(parts[3]!, LIMITS[3]!, error),
		weekdays: parseField(parts[4]!, LIMITS[4]!, error),
		dayWildcard: parts[2]!.startsWith('*'),
		weekdayWildcard: parts[4]!.startsWith('*'),
	};
	cache.set(expression, fields);
	return fields;
}

function parseField(
	raw: string,
	limit: { name: string; min: number; max: number },
	error: (message: string) => Error,
): Set<number> {
	if (!raw) throw invalid(limit, error);
	const values = new Set<number>();
	for (const part of raw.split(',')) {
		if (!part) throw invalid(limit, error);
		const [range, stepRaw] = part.split('/');
		if (stepRaw !== undefined && (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1))
			throw invalid(limit, error);
		const step = stepRaw === undefined ? 1 : Number(stepRaw);
		let start: number;
		let end: number;
		if (range === '*') {
			start = limit.min;
			end = limit.max;
		} else if (range?.includes('-')) {
			const [a, b] = range.split('-');
			if (!isNumber(a) || !isNumber(b)) throw invalid(limit, error);
			start = Number(a);
			end = Number(b);
		} else {
			if (!isNumber(range)) throw invalid(limit, error);
			start = Number(range);
			end = stepRaw === undefined ? start : limit.max;
		}
		if (start < limit.min || end > limit.max || start > end) throw invalid(limit, error);
		for (let value = start; value <= end; value += step) values.add(value);
	}
	if (values.size === 0) throw invalid(limit, error);
	return values;
}

function isNumber(value: string | undefined): boolean {
	return value !== undefined && /^\d+$/.test(value);
}

function invalid(
	limit: { name: string; min: number; max: number },
	error: (message: string) => Error,
): Error {
	return error(`Cron ${limit.name} must be between ${limit.min} and ${limit.max}.`);
}

/** True when `date` (UTC) matches the expression. */
export function cronMatches(date: Date, expression: string): boolean {
	const fields = parseCron(expression);
	return (
		fields.minutes.has(date.getUTCMinutes()) &&
		fields.hours.has(date.getUTCHours()) &&
		fields.months.has(date.getUTCMonth() + 1) &&
		dayMatches(fields, date.getUTCDate(), date.getUTCDay())
	);
}

/**
 * Whether a calendar day matches the day-of-month and weekday fields. As in standard (Vixie/POSIX)
 * cron: when both fields are restricted the day matches if either does; when either is a wildcard
 * the two are ANDed, so the restricted one alone decides.
 */
function dayMatches(fields: CronFields, dayOfMonth: number, weekday: number): boolean {
	const dayOk = fields.days.has(dayOfMonth);
	const weekdayOk = fields.weekdays.has(weekday);
	if (fields.dayWildcard || fields.weekdayWildcard) return dayOk && weekdayOk;
	return dayOk || weekdayOk;
}

/**
 * Next matching minute strictly after `from` (epoch ms), or null when the expression cannot match
 * within a year (for example 31 February). A year is enough for every practical schedule; a
 * schedule that never fires is rejected by the caller rather than silently never running.
 */
export function nextCronTime(expression: string, from: number): number | null {
	parseCron(expression);
	const start = Math.floor(from / 60_000) * 60_000 + 60_000;
	const limit = start + 366 * 86_400_000;
	for (let time = start; time <= limit; time += 60_000) {
		if (cronMatches(new Date(time), expression)) return time;
	}
	return null;
}

// ------------------------------------------------------------------ schedules (D283)

/**
 * Schedule expressions for the cron service (docs/CRON.md §8). A superset of the five-field form:
 *
 * - five fields, matched against the wall clock of an IANA time zone (default UTC);
 * - nicknames: `@hourly`, `@daily`/`@midnight`, `@weekly`, `@monthly`, `@yearly`/`@annually`;
 * - `@every <n>m|h` (1 minute to 24 hours), anchored to a fixed instant and blind to the zone;
 * - `@at <ISO-8601>`: once. Without an offset the time is read in the schedule's zone.
 *
 * DST: a local time that a spring-forward gap skips runs at the first instant after the gap; a
 * local time that a fall-back overlap repeats runs once, at its first occurrence.
 *
 * The UTC helpers above (`parseCron`, `nextCronTime`, `cronMatches`) are unchanged for jobs,
 * backups and function triggers.
 */
export type ParsedSchedule =
	| { kind: 'cron'; expression: string; fields: CronFields }
	| { kind: 'every'; minutes: number }
	| { kind: 'at'; time: string };

export const CRON_NICKNAMES: Readonly<Record<string, string>> = {
	'@hourly': '0 * * * *',
	'@daily': '0 0 * * *',
	'@midnight': '0 0 * * *',
	'@weekly': '0 0 * * 0',
	'@monthly': '0 0 1 * *',
	'@yearly': '0 0 1 1 *',
	'@annually': '0 0 1 1 *',
};

const EVERY = /^@every\s+(\d{1,4})\s*(m|min|mins|minutes?|h|hours?)$/i;
const AT = /^@at\s+(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?$/i;
const MAX_EVERY_MINUTES = 24 * 60;
/** How far ahead `nextScheduleTime` looks before calling a schedule one that never fires. */
const SEARCH_DAYS = 4 * 366 + 1;
const MINUTE = 60_000;
const DAY = 86_400_000;

/** Parse any schedule expression. Throws `error(message)` with a user-facing message. */
export function parseSchedule(
	expression: string,
	error: (message: string) => Error = (message) => new Error(message),
): ParsedSchedule {
	const trimmed = expression.trim();
	if (trimmed.startsWith('@')) {
		const nickname = CRON_NICKNAMES[trimmed.toLowerCase()];
		if (nickname) return { kind: 'cron', expression: nickname, fields: parseCronWith(nickname, error) };
		const every = EVERY.exec(trimmed);
		if (every) {
			const amount = Number(every[1]);
			const minutes = every[2]!.toLowerCase().startsWith('h') ? amount * 60 : amount;
			if (minutes < 1 || minutes > MAX_EVERY_MINUTES) throw error('@every takes 1 minute to 24 hours, e.g. "@every 15m" or "@every 2h".');
			return { kind: 'every', minutes };
		}
		if (/^@at\b/i.test(trimmed)) {
			const at = AT.exec(trimmed);
			if (!at) throw error('Write a one-off time as "@at 2026-12-24T09:00" (optionally with Z or an offset such as +01:00).');
			const [year, month, day] = at[1]!.split('-').map(Number) as [number, number, number];
			const calendar = new Date(Date.UTC(year, month - 1, day));
			if (calendar.getUTCMonth() + 1 !== month || calendar.getUTCDate() !== day || Number(at[2]) > 23 || Number(at[3]) > 59 || Number(at[4] ?? 0) > 59)
				throw error(`"${at[1]} ${at[2]}:${at[3]}" is not a real date and time.`);
			return { kind: 'at', time: trimmed.slice(3).trim() };
		}
		if (/^@every\b/i.test(trimmed)) throw error('Write an interval as "@every 15m" or "@every 2h".');
		throw error(`Unknown schedule "${trimmed}". Use five cron fields, @hourly, @daily, @weekly, @monthly, @yearly, @every 15m or @at <time>.`);
	}
	return { kind: 'cron', expression: trimmed, fields: parseCronWith(trimmed, error) };
}

/** True for a zone name this runtime knows (`UTC` included). */
export function isValidTimeZone(timeZone: string): boolean {
	if (!/^[A-Za-z][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+){0,2}$/.test(timeZone)) return false;
	try {
		new Intl.DateTimeFormat('en-US', { timeZone });
		return true;
	} catch {
		return false;
	}
}

export interface NextScheduleOptions {
	/** IANA zone for five-field and `@at` schedules; default UTC. */
	timeZone?: string;
	/** `@every` counts from here (epoch ms); default 0 (the Unix epoch, minute-aligned). */
	anchor?: number;
}

/**
 * The first time strictly after `from` (epoch ms) the schedule fires, or null when it never fires
 * again (an `@at` in the past, or a field combination that cannot match within four years).
 */
export function nextScheduleTime(
	expression: string | ParsedSchedule,
	from: number,
	options: NextScheduleOptions = {},
): number | null {
	const parsed = typeof expression === 'string' ? parseSchedule(expression) : expression;
	const timeZone = options.timeZone ?? 'UTC';
	if (parsed.kind === 'every') {
		const step = parsed.minutes * MINUTE;
		const anchor = Math.floor((options.anchor ?? 0) / MINUTE) * MINUTE;
		if (from < anchor) return anchor;
		return anchor + (Math.floor((from - anchor) / step) + 1) * step;
	}
	if (parsed.kind === 'at') {
		const time = atInstant(parsed.time, timeZone);
		return time > from ? time : null;
	}
	return nextZonedCron(parsed.fields, from, timeZone);
}

/** The next `count` fire times after `from`, for previews. */
export function upcomingScheduleTimes(
	expression: string | ParsedSchedule,
	from: number,
	count: number,
	options: NextScheduleOptions = {},
): number[] {
	const parsed = typeof expression === 'string' ? parseSchedule(expression) : expression;
	const out: number[] = [];
	let cursor = from;
	while (out.length < count) {
		const next = nextScheduleTime(parsed, cursor, options);
		if (next === null) break;
		out.push(next);
		cursor = next;
	}
	return out;
}

/** The smallest gap between two consecutive fire times in the next `sample` runs, in ms. */
export function scheduleIntervalMs(expression: string | ParsedSchedule, from: number, options: NextScheduleOptions = {}, sample = 6): number | null {
	const times = upcomingScheduleTimes(expression, from, sample, options);
	let smallest: number | null = null;
	for (let index = 1; index < times.length; index += 1) {
		const gap = times[index]! - times[index - 1]!;
		if (smallest === null || gap < smallest) smallest = gap;
	}
	return smallest;
}

// ---------------------------------------------------------------- zone arithmetic

interface LocalParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
	let found = formatters.get(timeZone);
	if (!found) {
		found = new Intl.DateTimeFormat('en-US', {
			timeZone,
			hourCycle: 'h23',
			year: 'numeric',
			month: 'numeric',
			day: 'numeric',
			hour: 'numeric',
			minute: 'numeric',
		});
		formatters.set(timeZone, found);
	}
	return found;
}

/** The wall clock in `timeZone` at `instant`. */
export function localParts(instant: number, timeZone: string): LocalParts {
	if (timeZone === 'UTC') {
		const date = new Date(instant);
		return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: date.getUTCHours(), minute: date.getUTCMinutes() };
	}
	const parts: Record<string, number> = {};
	for (const part of formatter(timeZone).formatToParts(new Date(instant))) if (part.type !== 'literal') parts[part.type] = Number(part.value);
	return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour! % 24, minute: parts.minute! };
}

/** Milliseconds the zone is ahead of UTC at `instant` (minute precision). */
function offsetAt(instant: number, timeZone: string): number {
	if (timeZone === 'UTC') return 0;
	const floored = Math.floor(instant / MINUTE) * MINUTE;
	const local = localParts(floored, timeZone);
	return Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - floored;
}

/**
 * The instant a local wall-clock minute happens: the earlier one in a fall-back overlap, the end
 * of the gap in a spring-forward gap.
 */
export function zonedInstant(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
	const naive = Date.UTC(year, month - 1, day, hour, minute);
	if (timeZone === 'UTC') return naive;
	const before = offsetAt(naive - 12 * 3_600_000, timeZone);
	const after = offsetAt(naive + 12 * 3_600_000, timeZone);
	const candidates = [...new Set([before, after])]
		.map((offset) => naive - offset)
		.filter((instant) => {
			const local = localParts(instant, timeZone);
			return local.year === year && local.month === month && local.day === day && local.hour === hour && local.minute === minute;
		})
		.sort((a, b) => a - b);
	if (candidates.length > 0) return candidates[0]!;
	// A gap: the first minute whose offset is the post-transition one.
	let low = naive - Math.max(before, after);
	let high = naive - Math.min(before, after);
	while (high - low > MINUTE) {
		const middle = Math.floor((low + high) / 2 / MINUTE) * MINUTE;
		if (offsetAt(middle, timeZone) === after) high = middle;
		else low = middle;
	}
	return high;
}

function nextZonedCron(fields: CronFields, from: number, timeZone: string): number | null {
	const hours = [...fields.hours].sort((a, b) => a - b);
	const minutes = [...fields.minutes].sort((a, b) => a - b);
	const start = localParts(from, timeZone);
	// Local midnight of the starting day, as a naive UTC timestamp (calendar arithmetic only).
	const firstDay = Date.UTC(start.year, start.month - 1, start.day);
	const fromNaive = Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute);
	for (let offsetDays = 0; offsetDays <= SEARCH_DAYS; offsetDays += 1) {
		const day = new Date(firstDay + offsetDays * DAY);
		const month = day.getUTCMonth() + 1;
		const date = day.getUTCDate();
		if (!fields.months.has(month) || !dayMatches(fields, date, day.getUTCDay())) continue;
		const year = day.getUTCFullYear();
		for (const hour of hours) {
			for (const minute of minutes) {
				// Cheap pre-filter: a wall-clock minute three hours before `from`'s cannot come after it.
				if (Date.UTC(year, month - 1, date, hour, minute) < fromNaive - 3 * 3_600_000) continue;
				const instant = zonedInstant(year, month, date, hour, minute, timeZone);
				if (instant > from) return instant;
			}
		}
	}
	return null;
}

function atInstant(value: string, timeZone: string): number {
	const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?$/i.exec(value.trim());
	if (!match) return Number.NaN;
	const [, y, mo, d, h, mi, s, zone] = match;
	if (zone) {
		const normalised = zone.toUpperCase() === 'Z' ? 'Z' : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
		return Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s ?? '00'}${normalised}`);
	}
	return zonedInstant(Number(y), Number(mo), Number(d), Number(h), Number(mi), timeZone) + Number(s ?? 0) * 1000;
}
