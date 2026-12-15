/**
 * `yoal-helper` TEST BUILD entry point: the release helper plus the HA lab fault verbs
 * (docs/HA-PLAN.md W1, `faults.ts`). Built only by `bun run build:faults`, which the lab installs
 * through a systemd drop-in (tests/lab). The release `build` script compiles `main.ts`, which never
 * imports this file or `faults.ts`, so a release binary has no fault code to enable (HA-PLAN §10);
 * `faults-release.test.ts` checks that.
 */
import { runHelper } from './main.ts';
import { FaultInjector } from './faults.ts';
import { spawnRunner } from './systemd.ts';
import { checkCommand } from './check.ts';
import { loadHelperConfig } from './config.ts';
import { readFile } from 'node:fs/promises';

if (import.meta.main && process.argv[2] === 'check') {
	// The release check plus this build's active faults (D445): an active fault is a warning.
	const runner = spawnRunner();
	process.exitCode = await checkCommand(process.argv.slice(3), {
		loadConfig: () => loadHelperConfig(),
		run: (argv) => runner.run(argv, { timeoutMs: 10_000 }),
		extra: async () => {
			// A running helper persists its active faults here; `check` is a separate process.
			const raw = await readFile('/run/yoal-faults/active.json', 'utf8').catch(() => '[]');
			let active: Array<{ id?: string; params?: { verb?: string } }> = [];
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (Array.isArray(parsed)) active = parsed;
			} catch {
				// An unreadable file reads as none; the warning below still names the build.
			}
			return [
				active.length === 0
					? { id: 'faults', title: 'Fault build, no active faults', status: 'warn' as const, detail: 'This is the lab fault build: fault verbs are enabled.', fix: 'Install the release helper outside the lab.' }
					: {
							id: 'faults',
							title: `${active.length} fault${active.length === 1 ? '' : 's'} active`,
							status: 'warn' as const,
							detail: active.map((fault) => `${fault.id ?? '?'} (${fault.params?.verb ?? '?'})`).join(', '),
							fix: 'Revert them through the lab driver, or restart yoal-helper (a restart reverts every fault).',
						},
			];
		},
	});
} else if (import.meta.main) {
	await runHelper({
		async extend({ systemctlPath, log }) {
			const faults = new FaultInjector({
				runner: spawnRunner(),
				systemctlPath,
				log: (level, message) => log(level, `faults: ${message}`),
			});
			log('warn', 'TEST BUILD: fault injection verbs are enabled on this helper');
			// A helper that restarted with faults active reverts them: their timers died with it.
			await faults.clearAll('startup sweep').catch((error: unknown) =>
				log('error', `faults: startup sweep failed: ${error instanceof Error ? error.message : String(error)}`),
			);
			return { routes: (request, url) => faults.handle(request, url) };
		},
	}).catch((error: unknown) => {
		console.error(`[yoal-helper] fatal: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
