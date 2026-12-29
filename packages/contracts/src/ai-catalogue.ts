import type { AiCatalogueEntry } from './ai.ts';

/**
 * Versioned platform AI model catalogue (docs/AI.md §5.2, AI5).
 *
 * Every entry pins an exact commit SHA / release asset and records its verified licence from
 * N0 spike S6 (2026-12-06). NudeNet v3 (confirmed AGPL-3.0) is deliberately omitted from the
 * default catalogue.
 */

export const AI_CATALOGUE_VERSION = '2026-12-29.1';

export const aiCatalogue: readonly AiCatalogueEntry[] = [
	{
		id: 'falconsai-nsfw-int8',
		name: 'nsfw',
		displayName: 'Falconsai NSFW Classifier (uint8 ONNX)',
		description:
			'Fast CPU image moderation classifier (normal vs nsfw). Default shared model behind /v1/moderations (AI29). Does not detect CSAM.',
		tasks: ['moderate'],
		engine: 'yoal-tasks',
		engineVersion: '0.3',
		format: 'onnx',
		source: {
			kind: 'hf',
			repo: 'onnx-community/nsfw_image_detection-ONNX',
			revision: '1ceb3c7fe1e9f3f2507e6df577437f23a9149fd5',
			files: [
				// The uint8 export: the int8 one quantises weights as signed int8, and onnxruntime's CPU
				// ConvInteger kernel only takes uint8 (NOT_IMPLEMENTED at session start).
				{
					path: 'onnx/model_uint8.onnx',
					bytes: 87_333_629,
					sha256: 'd9afb1e057104e6cc8616d174f0f6a8b8b0389c839eea7d5efa4bdf1a77efd27',
				},
				{ path: 'config.json', bytes: 764 },
				{ path: 'preprocessor_config.json', bytes: 353 },
			],
		},
		bytes: 87_334_746,
		profile: {
			devices: ['cpu'],
			minMemoryMb: 512,
			recommendedMemoryMb: 512,
			quantization: 'int8',
			cpuThreadsHint: 4,
		},
		options: {
			taskHead: 'classify-image',
			modelFile: 'onnx/model_uint8.onnx',
		},
		licence: {
			spdx: 'Apache-2.0',
			url: 'https://huggingface.co/Falconsai/nsfw_image_detection',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
		taskManifest: {
			head: 'classify-image',
			modelFile: 'onnx/model_uint8.onnx',
			inputSize: [224, 224],
			mean: [0.5, 0.5, 0.5],
			std: [0.5, 0.5, 0.5],
			labels: ['normal', 'nsfw'],
			flaggedLabels: ['nsfw'],
			defaultThreshold: 0.7,
		},
		defaultShared: true,
		benchmarkNote: 'S3 (4 threads): 24.3 img/s (41 ms p50), 301 MB peak RSS, 0.34 s cold start.',
	},
	{
		id: 'pp-ocrv5-en-mobile',
		name: 'pp-ocrv5',
		displayName: 'PP-OCRv5 Mobile OCR (EN, ONNX)',
		description: 'Fast CPU OCR for scanned documents, receipts and PDFs with positioned text boxes.',
		tasks: ['read'],
		engine: 'yoal-tasks',
		engineVersion: '0.3',
		format: 'onnx',
		source: {
			kind: 'hf',
			repo: 'monkt/paddleocr-onnx',
			revision: '7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65',
			files: [
				// PaddlePaddle's own mobile detector. The one in this repository is the 88 MB server model,
				// which finds the same lines and takes about five times as long on a CPU.
				{
					path: 'detection/v5/det-mobile.onnx',
					bytes: 4_826_518,
					sha256: 'a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d',
					url: 'https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx/resolve/e6f4fa85f00e168c862bc462aebca69eef9b3d3d/inference.onnx',
				},
				{
					path: 'languages/english/rec.onnx',
					bytes: 7_830_888,
					sha256: '4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7',
				},
				{ path: 'languages/english/dict.txt', bytes: 1_416 },
			],
		},
		bytes: 12_658_822,
		profile: {
			devices: ['cpu'],
			minMemoryMb: 1024,
			recommendedMemoryMb: 1536,
			cpuThreadsHint: 4,
		},
		options: {
			taskHead: 'ocr',
			ocrLanguage: 'en',
		},
		licence: {
			spdx: 'Apache-2.0',
			url: 'https://huggingface.co/monkt/paddleocr-onnx',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
		taskManifest: {
			head: 'ocr',
			detFile: 'detection/v5/det-mobile.onnx',
			recFile: 'languages/english/rec.onnx',
			dictFile: 'languages/english/dict.txt',
			language: 'en',
		},
		benchmarkNote: 'S3 (4 threads): 1.80 A4 pages/s (8 ms PDF raster + 539 ms OCR p50), 976 MB peak RSS.',
	},
	{
		id: 'kokoro-82m-onnx',
		name: 'kokoro-82m',
		displayName: 'Kokoro-82M Text-to-Speech (ONNX)',
		description: 'Natural English/multilingual CPU text-to-speech running nearly 5× faster than real-time.',
		tasks: ['speak'],
		engine: 'yoal-tasks',
		engineVersion: '0.3',
		format: 'onnx',
		source: {
			kind: 'url',
			files: [
				{
					path: 'kokoro-v1.0.onnx',
					bytes: 325_532_387,
					sha256: '7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5',
					url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx',
				},
				{
					path: 'voices-v1.0.bin',
					bytes: 28_214_398,
					sha256: 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d',
					url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin',
				},
			],
		},
		bytes: 353_746_785,
		profile: {
			devices: ['cpu'],
			minMemoryMb: 1536,
			recommendedMemoryMb: 2048,
			cpuThreadsHint: 4,
		},
		options: {
			taskHead: 'speak',
			modelFile: 'kokoro-v1.0.onnx',
			voicesFile: 'voices-v1.0.bin',
		},
		licence: {
			spdx: 'Apache-2.0',
			url: 'https://huggingface.co/hexgrad/Kokoro-82M',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
		taskManifest: {
			head: 'speak',
			modelFile: 'kokoro-v1.0.onnx',
			voicesFile: 'voices-v1.0.bin',
			defaultVoice: 'af_heart',
		},
		benchmarkNote: 'S3 (4 threads): 4.8× real-time (RTF 0.208), 1.29 GB peak RSS.',
	},
	{
		id: 'bge-small-en-v1.5',
		name: 'bge-small-en',
		displayName: 'BGE Small EN v1.5 (Embeddings)',
		description: 'Compact 384-dim English text embeddings in native safetensors for fast CPU inference via TEI.',
		tasks: ['embed'],
		engine: 'tei',
		engineVersion: '1.9',
		format: 'safetensors',
		source: {
			kind: 'hf',
			repo: 'BAAI/bge-small-en-v1.5',
			revision: '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a',
			files: [
				{
					path: 'model.safetensors',
					bytes: 133_466_304,
					sha256: '3c9f31665447c8911517620762200d2245a2518d6e7208acc78cd9db317e21ad',
				},
				// How the token vectors become one text vector: TEI refuses to start without it.
				{ path: '1_Pooling/config.json', bytes: 190 },
				{ path: 'modules.json', bytes: 349 },
				{ path: 'config_sentence_transformers.json', bytes: 124 },
				{ path: 'sentence_bert_config.json', bytes: 52 },
				{ path: 'config.json', bytes: 743 },
				{ path: 'tokenizer.json', bytes: 711_396 },
				{ path: 'tokenizer_config.json', bytes: 366 },
				{ path: 'vocab.txt', bytes: 231_508 },
			],
		},
		bytes: 134_411_032,
		profile: {
			devices: ['cpu', 'nvidia'],
			minMemoryMb: 512,
			recommendedMemoryMb: 1024,
			contextLength: 512,
			cpuThreadsHint: 4,
		},
		options: {
			maxClientBatchSize: 256,
		},
		licence: {
			spdx: 'MIT',
			url: 'https://huggingface.co/BAAI/bge-small-en-v1.5',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
	},
	{
		id: 'qwen3-embedding-0.6b',
		name: 'qwen3-embed-0.6b',
		displayName: 'Qwen3 Embedding 0.6B (GGUF Q8)',
		description:
			'Multilingual 1024-dim text embeddings, up to 2,048 tokens per text, served by llama.cpp.',
		tasks: ['embed'],
		engine: 'llama.cpp',
		engineVersion: 'b13741',
		format: 'gguf',
		source: {
			kind: 'hf',
			repo: 'Qwen/Qwen3-Embedding-0.6B-GGUF',
			revision: '370f27d7550e0def9b39c1f16d3fbaa13aa67728',
			files: [
				{
					path: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
					bytes: 639_150_592,
					sha256: '06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439',
				},
			],
		},
		bytes: 639_150_592,
		profile: {
			devices: ['cpu'],
			minMemoryMb: 1536,
			recommendedMemoryMb: 2048,
			contextLength: 2048,
			quantization: 'Q8_0',
			cpuThreadsHint: 4,
		},
		options: {
			modelFile: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
			maxModelLen: 8192,
			pooling: 'last',
		},
		licence: {
			spdx: 'Apache-2.0',
			url: 'https://huggingface.co/Qwen/Qwen3-Embedding-0.6B',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
		benchmarkNote: 'Production CPU (4 threads): three short texts in 0.21 s, 1.01 GB in use.',
	},
	{
		id: 'bge-reranker-v2-m3',
		name: 'bge-reranker-v2-m3',
		displayName: 'BGE Reranker v2 M3 (GGUF Q8)',
		description:
			'Multilingual reranker: orders documents by how well they answer a query. Served by llama.cpp.',
		tasks: ['rerank'],
		engine: 'llama.cpp',
		engineVersion: 'b13741',
		format: 'gguf',
		source: {
			kind: 'hf',
			repo: 'gpustack/bge-reranker-v2-m3-GGUF',
			revision: '3093af03b1a635e67b084b1d8c03c5f5e020fd05',
			files: [
				{
					path: 'bge-reranker-v2-m3-Q8_0.gguf',
					bytes: 635_676_416,
					sha256: 'a43c7c9b11a4c1517e5bf95151960e1621d1b72f7a493364b01e386cf1aaa1d3',
				},
			],
		},
		bytes: 635_676_416,
		profile: {
			devices: ['cpu'],
			minMemoryMb: 1536,
			recommendedMemoryMb: 2048,
			contextLength: 2048,
			quantization: 'Q8_0',
			cpuThreadsHint: 4,
		},
		options: {
			modelFile: 'bge-reranker-v2-m3-Q8_0.gguf',
			maxModelLen: 8192,
		},
		licence: {
			spdx: 'Apache-2.0',
			url: 'https://huggingface.co/BAAI/bge-reranker-v2-m3',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
		benchmarkNote: 'Production CPU (4 threads): one query against two documents in 0.26 s.',
	},
	{
		id: 'whisper-large-v3-turbo-ct2',
		name: 'whisper-turbo',
		displayName: 'Whisper Large v3 Turbo (CTranslate2 int8)',
		description: 'Multilingual speech-to-text transcription running faster than real-time on CPU.',
		tasks: ['transcribe'],
		engine: 'whisper',
		engineVersion: '1.2',
		format: 'ctranslate2',
		source: {
			kind: 'hf',
			repo: 'mobiuslabsgmbh/faster-whisper-large-v3-turbo',
			revision: '0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf',
			files: [
				{
					path: 'model.bin',
					bytes: 1_617_884_929,
					sha256: 'e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da',
				},
				{ path: 'config.json', bytes: 2_263 },
				{ path: 'preprocessor_config.json', bytes: 340 },
				{ path: 'tokenizer.json', bytes: 2_710_337 },
				{ path: 'vocabulary.json', bytes: 1_068_114 },
			],
		},
		bytes: 1_621_665_983,
		profile: {
			devices: ['cpu'],
			minMemoryMb: 2560,
			recommendedMemoryMb: 3072,
			quantization: 'int8',
			cpuThreadsHint: 4,
		},
		options: {
			computeType: 'int8',
		},
		licence: {
			spdx: 'MIT',
			url: 'https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
		benchmarkNote: 'S3 (4 threads): 3.78× real-time (RTF 0.264), 2.22 GB peak RSS.',
	},
	{
		id: 'qwen3-4b-gguf-q4km',
		name: 'qwen3-4b',
		displayName: 'Qwen3 4B Instruct (GGUF Q4_K_M)',
		description: 'Small local CPU chat and structured-extraction model served by llama.cpp.',
		tasks: ['chat'],
		engine: 'llama.cpp',
		engineVersion: 'b13741',
		format: 'gguf',
		source: {
			kind: 'hf',
			repo: 'Qwen/Qwen3-4B-GGUF',
			revision: 'bc640142c66e1fdd12af0bd68f40445458f3869b',
			files: [
				{
					path: 'Qwen3-4B-Q4_K_M.gguf',
					bytes: 2_497_280_256,
					sha256: '7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5',
				},
			],
		},
		bytes: 2_497_280_256,
		profile: {
			devices: ['cpu'],
			minMemoryMb: 5120,
			recommendedMemoryMb: 6144,
			contextLength: 8192,
			quantization: 'Q4_K_M',
			cpuThreadsHint: 4,
		},
		options: {
			modelFile: 'Qwen3-4B-Q4_K_M.gguf',
			maxModelLen: 8192,
		},
		licence: {
			spdx: 'Apache-2.0',
			url: 'https://huggingface.co/Qwen/Qwen3-4B-GGUF',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
		benchmarkNote: 'S7 (4 threads): 20–33 gen tok/s, 67–84 prompt tok/s, 4.25 GiB RAM @ 4096 ctx, 9.1 s cold start.',
	},
	{
		id: 'qwen3-8b-gguf-q4km',
		name: 'qwen3-8b',
		displayName: 'Qwen3 8B Instruct (GGUF Q4_K_M)',
		description: 'Higher-quality local CPU chat model on nodes with >= 10 GB free RAM; slower than 4B.',
		tasks: ['chat'],
		engine: 'llama.cpp',
		engineVersion: 'b13741',
		format: 'gguf',
		source: {
			kind: 'hf',
			repo: 'Qwen/Qwen3-8B-GGUF',
			revision: '7c41481f57cb95916b40956ab2f0b139b296d974',
			files: [
				{
					path: 'Qwen3-8B-Q4_K_M.gguf',
					bytes: 5_027_783_488,
					sha256: 'd98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785',
				},
			],
		},
		bytes: 5_027_783_488,
		profile: {
			devices: ['cpu'],
			minMemoryMb: 9216,
			recommendedMemoryMb: 12288,
			contextLength: 8192,
			quantization: 'Q4_K_M',
			cpuThreadsHint: 6,
		},
		options: {
			modelFile: 'Qwen3-8B-Q4_K_M.gguf',
			maxModelLen: 8192,
		},
		licence: {
			spdx: 'Apache-2.0',
			url: 'https://huggingface.co/Qwen/Qwen3-8B-GGUF',
			commercialUse: 'yes',
			conditions: [],
			gated: false,
		},
	},
];

export function findCatalogueEntry(idOrName: string): AiCatalogueEntry | undefined {
	return aiCatalogue.find((e) => e.id === idOrName || e.name === idOrName);
}
