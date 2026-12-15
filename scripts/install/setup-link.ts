/**
 * The installer's "Finish setup" step (D102, D321). The control plane reads the setup token from
 * the installer's file and, when that is missing or unreadable, writes its own to
 * `<YOAL_DATA_DIR>/setup-token` (apps/control-plane/src/lib/server/setup.ts). The installer looks
 * in the same places, in the same order, so the path it prints is the one that really holds the
 * token. The journal is the last resort, never the first thing an operator is told to grep.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The control plane ignores anything shorter (MIN_TOKEN_LENGTH in setup.ts). */
const MIN_TOKEN_LENGTH = 24;

/** Where the control plane looks for the setup token, in the order it looks. */
export function setupTokenFiles(env: ReadonlyMap<string, string>, installerFile: string): string[] {
	const configured = env.get('YOAL_SETUP_TOKEN_FILE')?.trim() || installerFile;
	const files = [configured];
	const dataDir = env.get('YOAL_DATA_DIR')?.trim();
	if (dataDir) files.push(join(dataDir, 'setup-token'));
	return [...new Set(files)];
}

export function readSetupToken(
	files: readonly string[],
	read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): { token: string; file: string } | null {
	for (const file of files) {
		try {
			const token = read(file).trim();
			if (token.length >= MIN_TOKEN_LENGTH) return { token, file };
		} catch {
			// Missing or unreadable: try the next place.
		}
	}
	return null;
}

export function setupLink(origin: string, token: string, adminEmail?: string): string {
	const url = new URL('/setup', origin);
	url.searchParams.set('token', token);
	if (adminEmail) url.searchParams.set('email', adminEmail);
	return url.toString();
}

/** What to print when no token could be read: the real files and `sudo cat` first, the journal last. */
export function missingTokenHelp(files: readonly string[], origin: string): string[] {
	const setup = new URL('/setup', origin).toString();
	return [
		`The setup token is not readable yet. The control plane keeps it in ${files.join(' or ')}.`,
		`Read it with:  sudo cat ${files[0]}${files.length > 1 ? `  (or: sudo cat ${files.slice(1).join(' ')})` : ''}`,
		`Then open:     ${setup}?token=<token>`,
		'If neither file exists, the control plane logs the full link on every start until an owner exists:',
		'  journalctl -u yoal-control-plane | grep setup',
	];
}

/** The reminder under a printed link. */
export function lostLinkHint(file: string): string {
	return `Lost it? sudo cat ${file}, then open /setup?token=<token>. Last resort: journalctl -u yoal-control-plane | grep setup`;
}
