import { describe, expect, test } from 'bun:test';
import { appVolumeMountPathProblem } from './app-volume.ts';

describe('app volume schemas', () => {
	test('mount paths reject system trees, the legacy /data and traversal', () => {
		expect(appVolumeMountPathProblem('/var/lib/app')).toBeNull();
		expect(appVolumeMountPathProblem('/mnt/data/app')).toBeNull();
		for (const path of ['/data', '/proc/x', '/etc/yoal', '/var/lib/yoal/x', 'data', '/mnt/data/', '/mnt/../etc'])
			expect(appVolumeMountPathProblem(path)).not.toBeNull();
	});
});
