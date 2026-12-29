import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneNodeImages } from './images.ts';
import { parseKeepImages } from './validate.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the hourly image prune', () => {
	test('keeps images of units and of sleeping AI servers, removes the rest', async () => {
		const quadletDir = mkdtempSync(join(tmpdir(), 'yoal-images-'));
		dirs.push(quadletDir);
		writeFileSync(join(quadletDir, 'app.container'), '[Container]\nImage=docker.io/library/redis:8\n');
		const removed: string[] = [];
		const image = (Id: string, name: string) => ({ Id, Names: [name], Size: 10, Containers: 0 });
		const result = await pruneNodeImages({
			quadletDir,
			podmanPath: 'podman',
			keep: ['ghcr.io/kieranholroyd/yoal-tasks:0.3'],
			runner: {
				run: async (argv: readonly string[]) => {
					if (argv[1] === 'rmi') removed.push(argv[2]!);
					const stdout =
						argv[1] === 'images'
							? JSON.stringify([
									image('unit', 'docker.io/library/redis:8'),
									image('asleep', 'ghcr.io/kieranholroyd/yoal-tasks:0.3'),
									image('old', 'ghcr.io/kieranholroyd/yoal-tasks:0.2'),
								])
							: '';
					return { code: 0, stdout, stderr: '' };
				},
			} as never,
		});
		expect(removed).toEqual(['old']);
		expect(result).toMatchObject({ kept: 2, reclaimedBytes: 10 });
	});

	test('only AI engine images can be named, so the list cannot pin anything else', () => {
		expect(parseKeepImages({})).toEqual([]);
		expect(parseKeepImages({ keep: ['ghcr.io/ggml-org/llama.cpp:server-b13741'] })).toHaveLength(1);
		expect(() => parseKeepImages({ keep: ['docker.io/library/redis:8'] })).toThrow();
		expect(() => parseKeepImages({ keep: 'ghcr.io/ggml-org/llama.cpp:server' })).toThrow();
		expect(() => parseKeepImages({ keep: new Array(201).fill('ghcr.io/ggml-org/llama.cpp:x') })).toThrow();
	});
});
