import { describe, expect, test } from 'bun:test';
import {
	aliasTargetWarnings,
	findRoute,
	formatDurationSpan,
	hardwareSuffix,
	hardwareTone,
	routeGroups,
	type RouteChoices,
	type RouteHardware
} from './ai.ts';

const cpuSlow: RouteHardware = {
	device: 'cpu',
	speed: 'slow',
	approxTokensPerSecond: 10,
	label: 'CPU — slow',
	note: 'rough',
	largeForCpu: true
};
const cpu: RouteHardware = { ...cpuSlow, speed: 'ok', label: 'CPU', largeForCpu: false };
const provider: RouteHardware = {
	device: 'provider',
	speed: 'fast',
	label: 'Provider',
	note: 'provider',
	largeForCpu: false
};

const choices: RouteChoices = {
	shared: [{ route: 'yoal/qwen3-4b', tasks: ['chat'], note: 'qwen3-4b', hardware: cpu }],
	servers: [
		{
			route: 'big',
			tasks: ['chat'],
			note: 'qwen3-8b',
			hardware: cpuSlow,
			warning: 'big runs a large model on CPU'
		}
	],
	aliases: [{ route: 'chat', tasks: [], note: 'big → yoal/qwen3-4b' }],
	providers: [
		{ name: 'openai', kind: 'openai-compatible', prefix: 'openai/', models: ['gpt-x'], hardware: provider }
	]
};

describe('findRoute', () => {
	test('finds exact, org-prefixed and provider routes', () => {
		expect(findRoute(choices, 'big')?.hardware?.label).toBe('CPU — slow');
		expect(findRoute(choices, 'org_1/big')?.hardware?.label).toBe('CPU — slow');
		expect(findRoute(choices, 'yoal/qwen3-4b')?.hardware?.label).toBe('CPU');
		expect(findRoute(choices, 'openai/anything')?.hardware?.device).toBe('provider');
		expect(findRoute(choices, 'org_1/openai/anything')?.hardware?.device).toBe('provider');
	});

	test('returns null for unknown or empty routes', () => {
		expect(findRoute(choices, '')).toBeNull();
		expect(findRoute(choices, 'nope')).toBeNull();
		expect(findRoute(choices, 'openai/')).toBeNull();
	});
});

describe('aliasTargetWarnings', () => {
	test('one warning per large CPU target, none for the rest', () => {
		expect(aliasTargetWarnings(choices, ['big', 'org_1/big', 'yoal/qwen3-4b', 'openai/x'])).toEqual([
			'big runs a large model on CPU'
		]);
		expect(aliasTargetWarnings(choices, ['yoal/qwen3-4b'])).toEqual([]);
	});
});

describe('hardware display', () => {
	test('suffix and tone', () => {
		expect(hardwareSuffix(cpuSlow)).toBe(' · CPU — slow, ~10 tok/s');
		expect(hardwareSuffix(provider)).toBe(' · Provider');
		expect(hardwareSuffix(undefined)).toBe('');
		expect(hardwareTone(cpuSlow)).toBe('warning');
		expect(hardwareTone({ ...cpuSlow, speed: 'very-slow' })).toBe('danger');
		expect(hardwareTone(cpu)).toBe('neutral');
		expect(hardwareTone(provider)).toBe('info');
	});

	test('provider models carry the provider expectation into the groups', () => {
		const groups = routeGroups(choices);
		const providerGroup = groups.find((group) => group.label === 'Provider models');
		expect(providerGroup?.items[0]?.hardware?.label).toBe('Provider');
	});
});

describe('formatDurationSpan', () => {
	test('formats both epoch-ms numbers and ISO timestamps', () => {
		expect(formatDurationSpan(1_000, 1_450)).toBe('450ms');
		expect(formatDurationSpan(1_000, 4_250)).toBe('3.3s');
		expect(formatDurationSpan('2026-12-17T00:00:00Z', '2026-12-17T00:02:15Z')).toBe('2m 15s');
		expect(formatDurationSpan(null, 2_000)).toBeNull();
		expect(formatDurationSpan(2_000, 1_000)).toBeNull();
	});
});
