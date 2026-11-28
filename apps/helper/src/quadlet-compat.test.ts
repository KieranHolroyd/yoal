import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { podmanArg } from './units.ts';

/**
 * Quadlet keys that only Podman 5 knows. Podman 4.9 (Ubuntu 24.04) refuses a whole `.container`
 * file over one of them, so the unit is never generated and every start fails with "Unit … not
 * found". Write them as `PodmanArgs=` (`podmanArg`) instead. Checked against Podman 4.9.3's
 * `quadlet -dryrun` on 2026-11-28.
 */
const PODMAN5_ONLY = ['NetworkAlias', 'AddHost', 'Entrypoint', 'WorkingDirectory', 'StopTimeout', 'GroupAdd', 'ReloadCmd'];
const RENDERERS = ['units.ts', 'kubernetes.ts', 'systemd.ts'];

describe('Quadlet files work on Podman 4.9', () => {
	test('no renderer writes a Podman-5-only key into a [Container] section', () => {
		for (const file of RENDERERS) {
			const source = readFileSync(join(import.meta.dir, file), 'utf8');
			// Only `[Container]` renderers matter: WorkingDirectory= is fine in a plain systemd unit.
			for (const block of source.split(/lines\.push\('\[Container\]'\);/).slice(1)) {
				const section = block.split(/lines\.push\('\[(Service|Install|Unit)\]'\);/)[0]!;
				for (const key of PODMAN5_ONLY)
					expect(section.match(new RegExp(`push\\(\`${key}=|push\\('${key}=`))?.[0] ?? null, `${file}: ${key}=`).toBeNull();
			}
		}
	});

	test('podmanArg quotes one flag for Quadlet', () => {
		expect(podmanArg('network-alias', 'db-1')).toBe('PodmanArgs="--network-alias=db-1"');
		expect(podmanArg('add-host', 'db-1:10.89.0.1')).toBe('PodmanArgs="--add-host=db-1:10.89.0.1"');
		expect(podmanArg('entrypoint', '/run/x%y')).toBe('PodmanArgs="--entrypoint=/run/x%%y"');
	});
});
