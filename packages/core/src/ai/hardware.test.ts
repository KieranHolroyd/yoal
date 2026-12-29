import { describe, expect, test } from 'bun:test';
import { aiCatalogue } from '@yoal/contracts';
import {
	bytesPerParam,
	cpuLargeModelWarning,
	estimateParams,
	hardwareExpectation,
	isLargeForCpu,
	providerExpectation,
	type HardwareModelFacts,
} from './hardware.ts';

const entry = (name: string): HardwareModelFacts => {
	const found = aiCatalogue.find((item) => item.name === name);
	if (!found) throw new Error(`catalogue has no ${name}`);
	return found;
};

describe('estimateParams', () => {
	test('reads the size from the model name', () => {
		expect(estimateParams({ name: 'qwen3-8b', bytes: 0 })).toBe(8e9);
		expect(estimateParams({ name: 'gpt-oss-20b', bytes: 0 })).toBe(20e9);
		expect(estimateParams({ name: 'qwen3-embed-0.6b', bytes: 0 })).toBe(0.6e9);
		expect(estimateParams({ name: 'kokoro-82m', bytes: 0 })).toBe(82e6);
	});

	test('does not mistake version numbers for sizes', () => {
		// "v2-m3" and "qwen3" carry no size; the weights decide (0.64 GB at 8 bits: about 0.6 billion).
		const reranker = entry('bge-reranker-v2-m3');
		expect(estimateParams(reranker)).toBe(Math.round(reranker.bytes / 1.06));
	});

	test('falls back to the weight size and format', () => {
		expect(estimateParams({ name: 'mystery', bytes: 6e9, format: 'gguf' })).toBe(10e9);
		expect(estimateParams({ name: 'mystery', bytes: 2e9, format: 'safetensors' })).toBe(1e9);
		expect(estimateParams({ name: 'mystery', bytes: 0 })).toBeNull();
	});

	test('quantisation sets the bytes per parameter', () => {
		expect(bytesPerParam('gguf', 'Q4_K_M')).toBe(0.6);
		expect(bytesPerParam('gguf', 'Q8_0')).toBe(1.06);
		expect(bytesPerParam('onnx', 'int8')).toBe(1.06);
		expect(bytesPerParam('safetensors', 'bf16')).toBe(2);
		expect(bytesPerParam('safetensors', undefined)).toBe(2);
	});
});

describe('hardwareExpectation on CPU', () => {
	test('the S7 model lands on the low end of its measured speed', () => {
		const result = hardwareExpectation(entry('qwen3-4b'));
		expect(result.device).toBe('cpu');
		expect(result.speed).toBe('ok');
		expect(result.approxTokensPerSecond).toBe(20);
		expect(result.label).toBe('CPU');
		expect(result.note).toContain('rough');
		expect(result.largeForCpu).toBe(false);
	});

	test('an 8B chat model is slow and large for CPU', () => {
		const result = hardwareExpectation(entry('qwen3-8b'), { kind: 'cpu' });
		expect(result.speed).toBe('slow');
		expect(result.approxTokensPerSecond).toBe(10);
		expect(result.label).toBe('CPU — slow');
		expect(result.largeForCpu).toBe(true);
	});

	test('a 20B chat model on CPU is very slow', () => {
		const result = hardwareExpectation({ name: 'gpt-oss-20b', tasks: ['chat'], format: 'gguf', bytes: 12.1e9 }, 'cpu');
		expect(result.speed).toBe('very-slow');
		expect(result.label).toBe('CPU — very slow');
		expect(result.approxTokensPerSecond).toBe(4);
	});

	test('non-chat models show the measured benchmark and no tokens/s', () => {
		const result = hardwareExpectation(entry('nsfw'));
		expect(result.device).toBe('cpu');
		expect(result.speed).toBe('fast');
		expect(result.approxTokensPerSecond).toBeUndefined();
		expect(result.note).toContain('24.3 img/s');
		expect(result.largeForCpu).toBe(false);
	});

	test('every CPU catalogue entry gets a label and only qwen3-8b is large', () => {
		const large = aiCatalogue
			.filter((item) => item.profile.devices.includes('cpu'))
			.filter((item) => {
				const result = hardwareExpectation(item);
				expect(result.label.startsWith('CPU')).toBe(true);
				return result.largeForCpu;
			})
			.map((item) => item.name);
		expect(large).toEqual(['qwen3-8b']);
	});

	test('no model facts still says CPU', () => {
		expect(hardwareExpectation(null, 'cpu')).toMatchObject({ device: 'cpu', label: 'CPU' });
	});
});

describe('hardwareExpectation on other devices', () => {
	test('a GPU server is fast and never large-for-CPU', () => {
		const result = hardwareExpectation(entry('qwen3-8b'), { kind: 'gpu' });
		expect(result).toMatchObject({ device: 'gpu', speed: 'fast', label: 'GPU', largeForCpu: false });
		expect(result.approxTokensPerSecond).toBeUndefined();
	});

	test('a GPU-only model with no target is GPU', () => {
		const result = hardwareExpectation({ name: 'x-30b', tasks: ['chat'], bytes: 60e9, profile: { devices: ['nvidia'] } });
		expect(result.device).toBe('gpu');
	});

	test('provider routes say Provider', () => {
		expect(hardwareExpectation(entry('qwen3-8b'), 'provider')).toEqual(providerExpectation());
		expect(providerExpectation().label).toBe('Provider');
	});
});

describe('cpuLargeModelWarning', () => {
	test('warns only for large models on CPU', () => {
		const slow = hardwareExpectation(entry('qwen3-8b'), 'cpu');
		expect(cpuLargeModelWarning('qwen-big', slow)).toContain('qwen-big runs a large model on CPU');
		expect(cpuLargeModelWarning('qwen-big', slow)).toContain('roughly 10 tokens/s');
		expect(cpuLargeModelWarning('small', hardwareExpectation(entry('qwen3-4b'), 'cpu'))).toBeNull();
		expect(cpuLargeModelWarning('gpu', hardwareExpectation(entry('qwen3-8b'), 'gpu'))).toBeNull();
		expect(cpuLargeModelWarning('p', providerExpectation())).toBeNull();
		expect(cpuLargeModelWarning('none', null)).toBeNull();
	});

	test('isLargeForCpu uses bytes when the name says nothing', () => {
		expect(isLargeForCpu({ name: 'mystery', tasks: ['embed'], bytes: 5e9, format: 'safetensors' })).toBe(true);
		expect(isLargeForCpu({ name: 'mystery', tasks: ['embed'], bytes: 1e9, format: 'safetensors' })).toBe(false);
	});
});
