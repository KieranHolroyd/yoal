/**
 * Shell completion and "did you mean" for the CLI (D332). The top-level words come from the
 * command table in `main.ts`, so a new command or alias completes without touching this file.
 * Subcommands are read at completion time from each command's own `--help` text (its
 * `Commands:` section) through the hidden `yoal __complete <command>`, so they never drift from
 * what the command actually accepts.
 */

export const COMPLETION_SHELLS = ['bash', 'zsh', 'fish'] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

/** Words that are not in the command table but are accepted as the first argument. */
export const BUILTIN_WORDS = ['help', 'version', 'completion'] as const;

/** Global flags offered at the first position. */
const GLOBAL_FLAGS = ['--help', '--version', '--profile'];

export function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	if (!a.length) return b.length;
	if (!b.length) return a.length;
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
		}
		previous = current;
	}
	return previous[b.length]!;
}

/**
 * The closest known word within an edit distance of 2, or undefined. A suggestion must keep at
 * least one character of the input, so `yoal xy` never suggests `ai`. Ties go to the
 * alphabetically first word, so the hint is stable.
 */
export function suggestCommand(input: string, candidates: Iterable<string>, maxDistance = 2): string | undefined {
	const word = input.toLowerCase();
	let best: { name: string; distance: number } | undefined;
	for (const name of [...new Set(candidates)].sort()) {
		const distance = levenshtein(word, name.toLowerCase());
		if (distance > maxDistance || distance >= word.length) continue;
		if (!best || distance < best.distance) best = { name, distance };
	}
	return best?.name;
}

/**
 * Subcommand names from a usage text: the first word of each line indented by exactly two
 * spaces under a `Commands:` heading, up to the next heading. `a|b` lines give both names.
 * Continuation lines (indented further) and placeholders (`<x>`, `[x]`, flags) are skipped.
 */
export function subcommandsFromUsage(usage: string): string[] {
	const names = new Set<string>();
	let inCommands = false;
	for (const line of usage.split('\n')) {
		if (/^\S.*:\s*$/.test(line)) {
			inCommands = /\b(?:sub)?commands\b|^groups:/i.test(line.trim());
			continue;
		}
		if (!inCommands) continue;
		const match = /^ {2}([a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*)(?=\s|$)/.exec(line);
		if (!match) continue;
		for (const name of match[1]!.split('|')) names.add(name);
	}
	return [...names];
}

/**
 * One-line descriptions for top-level commands from the main help text, keyed by command name.
 * Aliases missing from the help get no description.
 */
export function descriptionsFromHelp(help: string): Map<string, string> {
	const descriptions = new Map<string, string>();
	let inCommands = false;
	for (const line of help.split('\n')) {
		if (/^\S.*:\s*$/.test(line)) {
			inCommands = line.trim() === 'Commands:';
			continue;
		}
		if (!inCommands) continue;
		const match = /^ {2}([a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*)\S*(?:\s\S+)*?\s{2,}(\S.*)$/.exec(line);
		if (!match) continue;
		for (const name of match[1]!.split('|')) if (!descriptions.has(name)) descriptions.set(name, match[2]!.trim());
	}
	return descriptions;
}

export interface CompletionInput {
	/** Every first word: the command table's keys (aliases included) plus the built-ins. */
	commands: string[];
	descriptions?: Map<string, string>;
	/** The program name the script completes for. */
	program?: string;
}

export function completionScript(shell: CompletionShell, input: CompletionInput): string {
	const program = input.program ?? 'yoal';
	const commands = [...new Set([...input.commands, ...BUILTIN_WORDS])].sort();
	const descriptions = withPluralAliases(commands, input.descriptions ?? new Map<string, string>());
	if (shell === 'bash') return bashScript(program, commands);
	if (shell === 'zsh') return zshScript(program, commands, descriptions);
	return fishScript(program, commands, descriptions);
}

/** `projects`/`project`, `backup-targets`/`backup-target`: an alias borrows its pair's description. */
function withPluralAliases(commands: string[], descriptions: Map<string, string>): Map<string, string> {
	const out = new Map(descriptions);
	for (const name of commands) {
		if (out.has(name)) continue;
		const pair = name.endsWith('s') ? name.slice(0, -1) : `${name}s`;
		const description = descriptions.get(pair);
		if (description) out.set(name, description);
	}
	return out;
}

function shellFunctionName(program: string): string {
	return `_${program.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function bashScript(program: string, commands: string[]): string {
	const fn = shellFunctionName(program);
	return `# ${program} completion for bash. Load it with:
#   source <(${program} completion bash)
# or save it to a file your shell loads, e.g.:
#   ${program} completion bash > ~/.local/share/bash-completion/completions/${program}
${fn}() {
	local cur="\${COMP_WORDS[COMP_CWORD]}"
	if [[ \${COMP_CWORD} -eq 1 ]]; then
		COMPREPLY=( $(compgen -W "${[...commands, ...GLOBAL_FLAGS].join(' ')}" -- "$cur") )
	elif [[ \${COMP_CWORD} -eq 2 && "$cur" != -* ]]; then
		local subcommands
		subcommands="$(${program} __complete "\${COMP_WORDS[1]}" 2>/dev/null)"
		COMPREPLY=( $(compgen -W "$subcommands" -- "$cur") )
	fi
}
complete -o default -o bashdefault -F ${fn} ${program}
`;
}

function zshEscape(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, `'\\''`);
}

function zshScript(program: string, commands: string[], descriptions: Map<string, string>): string {
	const fn = shellFunctionName(program);
	const entries = commands
		.map((name) => {
			const description = descriptions.get(name);
			return `\t\t'${zshEscape(name)}${description ? `:${zshEscape(description)}` : ''}'`;
		})
		.join('\n');
	return `#compdef ${program}
# ${program} completion for zsh. Load it with:
#   source <(${program} completion zsh)
# or save it as _${program} in a directory on your $fpath, e.g.:
#   ${program} completion zsh > "\${fpath[1]}/_${program}"
${fn}() {
	local -a commands subcommands
	commands=(
${entries}
	)
	if (( CURRENT == 2 )); then
		_describe -t commands '${program} command' commands
	elif (( CURRENT == 3 )) && [[ "\${words[CURRENT]}" != -* ]]; then
		subcommands=(\${(f)"$(${program} __complete "\${words[2]}" 2>/dev/null)"})
		if (( \${#subcommands} )); then
			compadd -- \${subcommands}
		else
			_files
		fi
	else
		_files
	fi
}
if [[ "\${funcstack[1]}" == "${fn}" ]]; then
	${fn} "$@"
else
	compdef ${fn} ${program}
fi
`;
}

function fishEscape(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function fishScript(program: string, commands: string[], descriptions: Map<string, string>): string {
	const lines = commands.map((name) => {
		const description = descriptions.get(name);
		return `complete -c ${program} -f -n '__fish_use_subcommand' -a '${fishEscape(name)}'${
			description ? ` -d '${fishEscape(description)}'` : ''
		}`;
	});
	return `# ${program} completion for fish. Load it with:
#   ${program} completion fish | source
# or save it:
#   ${program} completion fish > ~/.config/fish/completions/${program}.fish
${lines.join('\n')}
complete -c ${program} -f -n 'test (count (commandline -opc)) -eq 2' -a '(${program} __complete (commandline -opc)[2] 2>/dev/null)'
complete -c ${program} -n '__fish_use_subcommand' -l profile -r -d 'Use a saved profile'
complete -c ${program} -n '__fish_use_subcommand' -s h -l help -d 'Show help'
complete -c ${program} -n '__fish_use_subcommand' -s v -l version -d 'Print the version'
`;
}

/**
 * Commands whose `--help` is not theirs to answer: `wrangler` passes every argument to Wrangler
 * (installing it first when it is missing), so asking it for help would run a package install.
 * `__complete` never calls these.
 */
export const PASSTHROUGH_COMMANDS: ReadonlySet<string> = new Set(['wrangler', 'completion']);

/**
 * Run a command's `--help` and capture what it prints, for `__complete`: `console.log` and
 * direct `process.stdout.write` both. Anything the handler throws is swallowed, because
 * completion must never print an error into the user's prompt.
 */
export async function captureUsage(handler: (argv: string[]) => Promise<void>): Promise<string> {
	const chunks: string[] = [];
	const originalLog = console.log;
	const originalWrite = process.stdout.write;
	console.log = (...values: unknown[]) => {
		chunks.push(`${values.map((value) => String(value)).join(' ')}\n`);
	};
	process.stdout.write = ((chunk: string | Uint8Array) => {
		chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
		return true;
	}) as typeof process.stdout.write;
	try {
		await handler(['--help']);
	} catch {
		// No usage, no completions.
	} finally {
		console.log = originalLog;
		process.stdout.write = originalWrite;
	}
	return chunks.join('');
}
