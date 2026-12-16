/**
 * Reads the value of a `--flag value` or `--flag=value` option from argv. A value that starts with
 * `--` is treated as the next flag, not as this option's value, so the fallback is returned.
 */
export function optionValue(args: readonly string[], flag: string, fallback = ''): string {
	const prefix = `${flag}=`;
	const index = args.findIndex((arg) => arg === flag || arg.startsWith(prefix));
	if (index < 0) return fallback;
	const raw = args[index]!.startsWith(prefix) ? args[index]!.slice(prefix.length) : args[index + 1];
	return raw && !raw.startsWith('--') ? raw : fallback;
}
