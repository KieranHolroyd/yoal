/**
 * What hardware a model runs on and roughly how fast it answers there (D463, docs/AI.md §12).
 *
 * The dashboard shows this as a badge next to every model picker ("CPU", "CPU — slow", "GPU",
 * "Provider") so nobody points an app at an 8B chat model on a CPU node and wonders why it crawls.
 * Pure on purpose: the catalogue row, server device and route kind are passed in, so `bun test`
 * covers it and the dashboard calls it on the server.
 *
 * The only measured CPU chat number is N0 spike S7 (docs/SPIKES.md): `Qwen3-4B` `Q4_K_M` (2.50 GB)
 * on `llama.cpp` with 4 threads generated **20.1–32.8 tokens/s** on an Apple M3 Pro. CPU token
 * generation is bound by memory bandwidth, so speed scales with the bytes read per token, that is
 * the weight size. Every other figure here extrapolates from the low end of S7 and is labelled
 * rough. x86_64 nodes have not been measured; GPUs have not been measured on Yoal at all (N6).
 */

export type HardwareDevice = 'cpu' | 'gpu' | 'provider';
export type HardwareSpeed = 'fast' | 'ok' | 'slow' | 'very-slow';

export interface HardwareExpectation {
	device: HardwareDevice;
	speed: HardwareSpeed;
	/** Rough generation speed for chat models on CPU; absent where nothing supports a number. */
	approxTokensPerSecond?: number;
	/** Short label for a badge: `CPU`, `CPU — slow`, `GPU`, `Provider`. */
	label: string;
	/** One sentence saying where the expectation comes from. */
	note: string;
	/** True when the model is too big to be pleasant on a CPU server (see `CPU_LARGE_*`). */
	largeForCpu: boolean;
}

/** The catalogue or model-row facts the expectation reads (`AiModelView`, `AiCatalogueEntry`). */
export interface HardwareModelFacts {
	name: string;
	tasks: readonly string[];
	engine?: string;
	format?: string;
	/** Total weight size in bytes. */
	bytes: number;
	profile?: { devices?: readonly string[]; quantization?: string };
	/** N0 benchmark note from the catalogue, shown instead of a guess when present. */
	benchmarkNote?: string;
}

/** A server's `device_json`, a device kind, or a provider route. */
export type HardwareTarget = HardwareDevice | { kind: 'cpu' | 'gpu' } | null | undefined;

/**
 * Tokens/s × GB for CPU chat: S7's low end (20.1 tok/s × 2.50 GB ≈ 50). Dividing by the weight
 * size in GB gives a conservative rough generation speed for any other GGUF on the same hardware.
 */
export const CPU_CHAT_TOKENS_PER_SECOND_GB = 50;

/** Chat speed buckets, in generated tokens per second. */
const FAST_TPS = 30;
const OK_TPS = 15;
const SLOW_TPS = 5;

/** Above these a model is "large for CPU" and an alias pointing at it gets a warning. */
export const CPU_LARGE_PARAMS = 7e9;
export const CPU_LARGE_BYTES = 4.5e9;

/** Tasks that generate tokens one at a time, where tokens/s is what the caller feels. */
const GENERATIVE_TASKS = new Set(['chat']);

const SPEED_WORDS: Record<HardwareSpeed, string> = {
	fast: '',
	ok: '',
	slow: ' — slow',
	'very-slow': ' — very slow',
};

/**
 * Parameter count from the model name (`qwen3-8b`, `gpt-oss-20b`, `kokoro-82m`), else from the
 * weight size and format. Returns null when neither says anything.
 */
export function estimateParams(model: Pick<HardwareModelFacts, 'name' | 'bytes' | 'format' | 'profile'>): number | null {
	const named = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)([bm])(?![a-z0-9])/i.exec(model.name);
	if (named) {
		const value = Number(named[1]);
		if (Number.isFinite(value) && value > 0) return value * (named[2]!.toLowerCase() === 'b' ? 1e9 : 1e6);
	}
	if (!model.bytes || model.bytes <= 0) return null;
	return Math.round(model.bytes / bytesPerParam(model.format, model.profile?.quantization));
}

/** Bytes each parameter takes on disk for a format and quantisation (rough). */
export function bytesPerParam(format: string | undefined, quantization: string | undefined): number {
	const quant = (quantization ?? '').toLowerCase();
	if (/q2|q3/.test(quant)) return 0.45;
	if (/q4|mxfp4|int4|nf4|awq|gptq/.test(quant)) return 0.6;
	if (/q5/.test(quant)) return 0.7;
	if (/q6/.test(quant)) return 0.82;
	if (/q8|int8|uint8|fp8/.test(quant)) return 1.06;
	if (/f32|fp32|float32/.test(quant)) return 4;
	if (/f16|fp16|bf16|float16|bfloat16/.test(quant)) return 2;
	// No quantisation recorded: GGUF downloads are almost always 4-bit, the rest 16-bit.
	if (format === 'gguf') return 0.6;
	return 2;
}

/** Whether a model is too big to run pleasantly on a CPU server. */
export function isLargeForCpu(model: HardwareModelFacts): boolean {
	const params = estimateParams(model);
	return (params !== null && params > CPU_LARGE_PARAMS) || model.bytes > CPU_LARGE_BYTES;
}

function deviceOf(model: HardwareModelFacts | null, target: HardwareTarget): HardwareDevice {
	if (target === 'provider') return 'provider';
	if (target === 'cpu' || target === 'gpu') return target;
	if (target && typeof target === 'object') return target.kind === 'gpu' ? 'gpu' : 'cpu';
	const devices = model?.profile?.devices ?? [];
	// The tested path is CPU: anything that can run there will, unless a server asks for a GPU.
	if (devices.length === 0 || devices.includes('cpu')) return 'cpu';
	return 'gpu';
}

function chatSpeed(tps: number): HardwareSpeed {
	if (tps >= FAST_TPS) return 'fast';
	if (tps >= OK_TPS) return 'ok';
	if (tps >= SLOW_TPS) return 'slow';
	return 'very-slow';
}

function sizeSpeed(bytes: number): HardwareSpeed {
	if (bytes < 500e6) return 'fast';
	if (bytes < 2.5e9) return 'ok';
	if (bytes < 8e9) return 'slow';
	return 'very-slow';
}

function formatParams(params: number): string {
	if (params >= 1e9) return `${Number((params / 1e9).toFixed(1))}B`;
	return `${Math.round(params / 1e6)}M`;
}

/** The expectation for a provider route (BYOK): Yoal does not run it, so it says nothing more. */
export function providerExpectation(): HardwareExpectation {
	return {
		device: 'provider',
		speed: 'fast',
		label: 'Provider',
		note: 'Runs at the provider; speed and price are the provider’s.',
		largeForCpu: false,
	};
}

/**
 * The hardware expectation for `model` on `target` (a server's device, a device kind, or
 * `'provider'`). Without a target the model's profile decides: CPU when it can run there.
 */
export function hardwareExpectation(model: HardwareModelFacts | null, target?: HardwareTarget): HardwareExpectation {
	const device = deviceOf(model, target);
	if (device === 'provider') return providerExpectation();
	if (device === 'gpu') {
		return {
			device: 'gpu',
			speed: 'fast',
			label: 'GPU',
			note: 'GPU serving has not been measured on Yoal yet (N6); expect it to be much faster than CPU.',
			largeForCpu: false,
		};
	}

	if (!model) {
		return { device: 'cpu', speed: 'ok', label: 'CPU', note: 'Runs on CPU.', largeForCpu: false };
	}

	const largeForCpu = isLargeForCpu(model);
	const params = estimateParams(model);
	const size = params !== null ? `${formatParams(params)}-parameter` : 'This';
	const generative = model.tasks.some((task) => GENERATIVE_TASKS.has(task));

	if (generative && model.bytes > 0) {
		const gb = model.bytes / 1e9;
		const tps = Math.max(1, Math.round(CPU_CHAT_TOKENS_PER_SECOND_GB / gb));
		const speed = chatSpeed(tps);
		return {
			device: 'cpu',
			speed,
			approxTokensPerSecond: tps,
			label: `CPU${SPEED_WORDS[speed]}`,
			note: `${size} model on CPU: roughly ${tps} tokens/s (rough, scaled from spike S7: a 4B model generated 20–33 tokens/s on 4 threads).`,
			largeForCpu,
		};
	}

	const speed = generative ? (params !== null && params > CPU_LARGE_PARAMS ? 'very-slow' : 'ok') : sizeSpeed(model.bytes);
	return {
		device: 'cpu',
		speed,
		label: `CPU${SPEED_WORDS[speed]}`,
		note: model.benchmarkNote
			? `Measured on CPU: ${model.benchmarkNote}`
			: `${size} model on CPU (rough, from its weight size).`,
		largeForCpu,
	};
}

/**
 * The non-blocking warning for an alias target that runs a large model on CPU, or null.
 * `route` is how the caller names the target.
 */
export function cpuLargeModelWarning(route: string, expectation: HardwareExpectation | null | undefined): string | null {
	if (!expectation || expectation.device !== 'cpu' || !expectation.largeForCpu) return null;
	const speed = expectation.approxTokensPerSecond
		? ` (roughly ${expectation.approxTokensPerSecond} tokens/s)`
		: '';
	return `${route} runs a large model on CPU and will be slow${speed}. Consider a GPU server or a provider, or a smaller model first.`;
}
