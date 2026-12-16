import { describe, expect, test } from 'bun:test';
import { barTone, cores, diskUsedBytes, megabytes, percent } from './capacity.js';

describe('capacity helpers', () => {
	test('percent clamps and handles unknown totals', () => {
		expect(percent(50, 200)).toBe(25);
		expect(percent(300, 200)).toBe(100);
		expect(percent(5, 0)).toBeNull();
		expect(percent(null, 100)).toBeNull();
	});

	test('disk used needs both numbers', () => {
		expect(diskUsedBytes({ diskTotalBytes: 100, diskFreeBytes: 40 })).toBe(60);
		expect(diskUsedBytes({ diskTotalBytes: null, diskFreeBytes: 40 })).toBeNull();
	});

	test('units read naturally', () => {
		expect(cores(1000)).toBe('1 core');
		expect(cores(2500)).toBe('2.5 cores');
		expect(cores(null)).toBe('—');
		expect(megabytes(512)).toBe('512 MB');
		expect(megabytes(2048)).toBe('2 GB');
		expect(megabytes(1536)).toBe('1.5 GB');
	});

	test('bar tones', () => {
		expect(barTone(50)).toBe('bg-info');
		expect(barTone(95)).toBe('bg-warning');
		expect(barTone(100)).toBe('bg-destructive');
	});
});
