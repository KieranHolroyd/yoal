/**
 * Secrets on the command line (D330). A value passed as an argument lands in shell history and
 * in `ps` output, so every command that takes a secret also takes `--<name>-stdin`, the way
 * `docker login --password-stdin` does, and warns when the argument form is used at a terminal.
 */
import { UsageError } from './errors.ts';
import { promptText, readAllStdin } from './prompt.ts';

/**
 * Read a secret piped on stdin: the whole input with one trailing newline dropped, so
 * `echo "$TOKEN" | yoal …` and `yoal … < file` both work and a value may still contain newlines.
 * At a terminal it asks with hidden input instead of waiting for end-of-file.
 */
export async function readSecretFromStdin(
	label: string,
	options: { stdin?: { isTTY?: boolean }; read?: () => Promise<string>; prompt?: (question: string) => Promise<string> } = {},
): Promise<string> {
	const stdin = options.stdin ?? process.stdin;
	const value = stdin.isTTY
		? await (options.prompt ?? ((question: string) => promptText(question, { secret: true })))(`${label}: `)
		: stripOneNewline(await (options.read ?? readAllStdin)());
	if (!value) throw new UsageError(`No ${label.toLowerCase()} on stdin.`);
	return value;
}

export function stripOneNewline(value: string): string {
	return value.replace(/\r?\n$/, '');
}

/**
 * Warn (on stderr, never stdout) that a secret was given as an argument at an interactive
 * terminal. Scripts and CI, where stdin is not a terminal, stay quiet.
 */
export function warnSecretArgument(
	flag: string,
	alternative: string,
	options: { isTTY?: boolean; write?: (text: string) => void } = {},
): boolean {
	const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY);
	if (!isTTY) return false;
	(options.write ?? ((text: string) => process.stderr.write(text)))(
		`Warning: ${flag} puts the secret in your shell history. Use ${alternative} instead.\n`,
	);
	return true;
}

/**
 * Resolve a secret given either as `--<flag> <value>` or `--<flag>-stdin`. Returns undefined when
 * neither was passed. Both together is a usage error.
 */
export async function secretFlag(
	args: { string(name: string): string | undefined; boolean(name: string): boolean },
	flag: string,
	label: string,
	stdinFlag = `${flag}-stdin`,
): Promise<string | undefined> {
	const value = args.string(flag);
	const fromStdin = args.boolean(stdinFlag);
	if (value !== undefined && fromStdin) throw new UsageError(`Use --${flag} or --${stdinFlag}, not both.`);
	if (fromStdin) return readSecretFromStdin(label);
	if (value !== undefined) warnSecretArgument(`--${flag}`, `--${stdinFlag}`);
	return value;
}
