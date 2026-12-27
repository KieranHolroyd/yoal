/**
 * The fields worth showing next to the message of an error line (docs/LOGS.md §7.2, D523), shared by
 * `yoal logs` and the dashboard's log stream. Other severities keep their fields in the record's
 * details and in `--json`, so ordinary output stays one line per record.
 */

/** Said elsewhere on the row, or the same on every line of an app. */
const NOISE = new Set(['level', 'severity', 'lvl', 'log.level', 'levelname', 'pid', 'hostname', 'v', 'time', 'ts', 'timestamp']);

export interface LogFieldSource {
	severity: string;
	source: string;
	body: string;
	attributes?: Record<string, string>;
}

export function errorLogFields(record: LogFieldSource): Array<{ key: string; value: string }> {
	if (record.severity !== 'error' && record.severity !== 'fatal') return [];
	// An access line's body already is its fields; a body without a message key is the whole line.
	if (record.source === 'access' || record.body.trimStart().startsWith('{')) return [];
	return Object.entries(record.attributes ?? {})
		.filter(([key, value]) => value !== '' && !NOISE.has(key.toLowerCase()) && value !== record.body && !record.body.includes(`${key}=`))
		.map(([key, value]) => ({ key, value }));
}

/** `code=EADDRINUSE note="two words"`: logfmt, each value on one line. */
export function logFieldText({ key, value }: { key: string; value: string }): string {
	return /[\s"=]/.test(value) ? `${key}=${JSON.stringify(value)}` : `${key}=${value}`;
}
