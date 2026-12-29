# Yoal — AI: model servers, an inference gateway, reading and moderation

Status: **N0 spikes + N1–N5 (CPU servers, AI gateway, BYOK providers & aliases, reading & moderation products, public direct access, org models, MCP tools & Open WebUI template) built, 2026-12-06.** N6–N7 (GPU & multi-copy scale) are designed and ready when GPU hardware lands. The mechanisms are
**proposals (AI1–AI30)**. Each one becomes a D-number when built (the next free ID was **D294** when this was
written; check the tail of DECISIONS.md first). Phases are **N0–N7** (§13). N0 results are recorded in
[SPIKES.md](./SPIKES.md) ("AI Inference N0 Spikes"). Sections describe the target design in the present tense.
"Today" means verified in the tree on 2026-12-06. Kieran answered the design questions the same day (§17.1):
**CPU-only is the tested path**, `aiServer` is its own resource with scale-to-zero (`stop`) in N2, the gateway
is a separate pure-HTTP process on `ingress` nodes only, platform models fetch directly from Hugging Face (no
`zot` mirroring), external providers and text-to-speech are in scope early, and a shared nudity model is on by
default.

Related: [CAPACITY.md](./CAPACITY.md) §8.2 (GPUs, RA11) and §12 (A7), [CLUSTERING.md](./CLUSTERING.md) §4.3
(loopback service endpoints) and §12.4 (MCP), [IAM.md](./IAM.md) (access keys, workload identity),
[FUNCTIONS.md](./FUNCTIONS.md) §4.5 (bindings), [EVENTS.md](./EVENTS.md) (storage events), [BROKERS.md](./BROKERS.md)
(queues), [QUOTAS.md](./QUOTAS.md), [REGISTRY.md](./REGISTRY.md), [ASSISTANT.md](./ASSISTANT.md),
[LOGS.md](./LOGS.md), [STEP-UP.md](./STEP-UP.md). Decisions it builds on: D43, D53, D184, D225, D241 and the
CAPACITY proposals RA1, RA2, RA8, RA11, RA12.

**Contents:** [0 Summary](#0-summary) · [1 Today](#1-today) · [2 Goals](#2-goals-and-non-goals) ·
[3 Vocabulary](#3-vocabulary) · [4 Tasks and engines](#4-tasks-and-engines) · [5 Models and the catalogue](#5-models-and-the-catalogue) ·
[6 Model servers](#6-model-servers) · [7 The gateway](#7-the-gateway) · [8 Direct access](#8-direct-access) ·
[9 Reading and moderation](#9-reading-and-moderation) · [10 Integration](#10-integration-with-the-rest-of-yoal) ·
[11 Security](#11-security-and-tenancy) · [12 Surfaces](#12-surfaces) · [13 Phases](#13-phases) ·
[14 Spikes](#14-spikes) · [15 Proposals](#15-proposals) · [16 Alternatives](#16-alternatives-considered) ·
[17 Risks and questions](#17-risks-and-open-questions)

---

## 0. Summary

An org should be able to say "give my app a chat model, an embedding model, OCR and a nudity check", get one
base URL and one key, point the OpenAI SDK at it, and see tokens, pages and images per project. An org with its
own GPU should be able to run any model it likes on that GPU and talk to the engine's full native API from its own
apps, with Yoal only placing, starting and watching it.

Seven ideas carry the plan:

1. **A model server is a platform-managed workload kind** (§6, AI6–AI10), like a broker or a cloud shell: Yoal
   picks the engine image, flags, weights, device and health checks. It is placed through
   `CapacityService.place` with a GPU or CPU claim, so it uses the CAPACITY ledger and pools rather than a second
   scheduler.
2. **Engines sit behind one seam** (§4, AI3). `vllm` for GPU text, vision, embeddings and speech;
   `llama.cpp` for GGUF on CPU or small GPUs; `tei` for embeddings and rerankers; `yoal-tasks`, a small
   first-party ONNX image, for nudity detection and classic OCR on CPU; `custom` for any image that speaks a
   declared protocol. A new engine is one driver file, not a new product.
3. **Models are pinned artifacts with a licence** (§5, AI4–AI5). A catalogue entry names an exact revision and
   file digests, the tasks it serves, its engine, its hardware profile and its licence terms. Weights are fetched by
   the agent into a content-addressed node cache, never by the model container, which runs without egress.
4. **One OpenAI-compatible gateway is the default way in** (§7, AI11–AI18). `https://ai.<contentDomain>/v1`
   speaks chat, completions, responses, embeddings, rerank, audio and moderations, plus two Yoal routes,
   `/v1/read` and `/v1/images/detect`. It authenticates IAM access keys and workload identity, enforces per-key
   rate limits and budgets, counts usage into a ledger, applies moderation policies, and routes to model server
   copies over the overlay. It runs as its own process on ingress nodes.
5. **Direct access is a first-class second path** (§8, AI19–AI20). A dedicated model server can be reached by its
   own org's workloads on a loopback service endpoint, and optionally on a public host, with the engine's native
   API (vLLM's tokenize, LoRA, pooling and score routes, TEI's `/embed`, the task runner's raw outputs). The gateway's
   metering and policies do not apply there; GPU-hours still do.
6. **Shared models and dedicated servers are both supported** (§6.4, AI9, AI29). A shared model is a
   platform-run server that many orgs call through the gateway, with per-org fair queueing and prefix-cache
   isolation. A dedicated server belongs to one org and runs on its pool or grant. One shared model ships with the
   gateway and is on for every org by default: a CPU nudity classifier behind `/v1/moderations`.
7. **Reading and moderation are products, not just models** (§9, AI21–AI24). `/v1/read` turns images and PDFs into
   text, Markdown or positioned blocks. `/v1/moderations` (OpenAI's shape) and `/v1/images/detect` classify and
   locate nudity. Moderation can also be a gateway policy on a key, and a storage event rule can moderate or read
   every upload into a bucket.

**CPU-only is the product that gets built and tested** (N1–N5): embeddings, nudity detection, OCR, speech in
and out, and small chat models run on today's nodes with no GPU work, and larger chat models are reached through
an org's own provider keys (§7.4). The maintainer has no GPU and is not planning one, so GPU serving stays
designed but is last (N6), gated on CAPACITY A7 and on someone running its spikes on real hardware (§14.2). The
`vllm` driver is still kept honest without a GPU by testing it against vLLM's CPU image (§17.2).

---

## 1. Today

Verified in the tree on 2026-12-06:

- **No inference anywhere.** No AI resource, table, route, binding or template. Workers AI and Vectorize are listed
  as "not offered" (FUNCTIONS.md §4.5). FEATURE-RESEARCH.md treated "a hosted model" as out of scope for the agent
  story; this plan does not change that, it adds inference as a tenant service.
- **GPU detection only.** `apps/agent/src/hardware.ts` (`gpuFacts()`) runs `nvidia-smi` for name, memory and PCI
  id, falls back to DRM render nodes with no vendor, and sends `hardware.gpus` on the heartbeat
  (`packages/contracts/src/cluster.ts` `nodeHardwareSchema`). The control plane derives `yoal.io/gpu` and
  `yoal.io/gpu-count` labels (`packages/core/src/nodes.ts` `derivedLabelsFor`). Nothing requests, claims or hands
  over a GPU: no `gpus` key in `workload.ts`, no `AddDevice`/`--device` in `apps/helper/src/units.ts`, and
  process units set `PrivateDevices=yes`. CAPACITY §8.2 designs the rest (RA11, phase A7, spike S3); none of it is
  built.
- **The managed-service pattern exists.** Brokers (`contracts/broker.ts`, `core/brokers.ts`, `0048_brokers.sql`,
  `desired.brokers`, `renderBrokerUnit`) and cloud shells (`0137_cloud_shells.sql`, `renderCloudShellUnit`) are
  platform-run containers per tenant resource. A model server copies that shape.
- **Credentials an app presents at runtime** already exist in three forms: object storage per-project S3 keys
  injected at attach time (API.md storage credentials), IAM `access_keys` with `restriction_json`, CIDRs and expiry
  (IAM.md, migration `0084_access_keys.sql`), and workload identity JWTs delivered to every workload and accepted
  as `Bearer` by REST and the registry (D184).
- **Private service access** is a loopback port on the consumer node, mTLS over the overlay, from the 21000–21999
  range (CLUSTERING §4.3, H6).
- **No edge rate limiting or request metering** beyond the database public-access proxy (D241: 60 new
  connections a minute per source, ban after 10 failures). Quotas have `quota.registerCounter()`; there is no
  per-org usage ledger and no billing (QUOTAS.md).
- **The assistant already speaks OpenAI-compatible HTTP** (`assistant/provider.ts` `streamChat`, ASSISTANT.md
  provider table lists vLLM). It can point at a Yoal shared model with no new code once one exists.
- **Storage events reach queues** (`object-create`/`object-delete` → broker queue → function consumer,
  EVENTS.md), not yet run end to end on a real node. Queue messages are capped at 128 KiB (BROKERS.md), so jobs
  carry object keys, not payloads.

---

## 2. Goals and non-goals

**Goals**

- G1. An app calls chat, embeddings, rerank, speech, reading and moderation through one OpenAI-compatible API,
  with keys, limits and usage per key and project.
- G2. An org runs any model it is licensed to run on its own hardware, and its apps can use the engine's full
  native API.
- G3. The platform operator can offer a curated set of shared models to every org, without one org starving or
  observing another.
- G4. Useful on CPU-only nodes: nudity detection, OCR, embeddings and small chat models run without a GPU.
- G5. Every model is pinned, licence-tracked and fetched by Yoal, so a model server never needs internet access.
- G6. Same surfaces as every other Yoal resource: dashboard, REST, CLI, MCP (within the MCP rules), docs, alerts,
  audit, blueprint.
- G7. One gateway for all of an app's AI calls, including the ones that go to an outside provider with the org's
  own key, so limits, policies and usage cover both.

**Non-goals (for this plan)**

- Training and fine-tuning. Fine-tuned weights and LoRA adapters can be uploaded and served (§5.3); producing them
  is a pipeline job's business.
- Image and video generation. The engine seam admits a diffusion engine later; nothing here is designed for it.
- Kubernetes-based serving stacks (llm-d, vLLM production-stack, KServe). They assume a Kubernetes control plane
  that Yoal's nodes do not run. Tenant k3s clusters (KUBERNETES.md) can still run them on a dedicated GPU.
- CSAM detection. Nudity classifiers do not detect child sexual abuse material, and Yoal never claims they do
  (§9.3). Hash-matching services are licensed and out of scope.
- Billing. Usage is counted and shown; price is an optional display, as in CAPACITY RA16.

---

## 3. Vocabulary

| Term | Meaning |
|---|---|
| **Task** | What a request asks for: `chat`, `embed`, `rerank`, `transcribe`, `speak`, `read`, `moderate`, `detect`. Fixed list (§4.1). |
| **Engine** | The serving software: `vllm`, `llama.cpp`, `tei`, `yoal-tasks`, `whisper`, `custom`. One driver each (§4.2). |
| **Model** | A catalogue row: pinned weights, tasks, engine, hardware profile, licence. Platform-scoped or org-scoped (§5). |
| **Model server** | A running engine serving one model (plus optional adapters), with one or more **copies** placed on nodes. Org-owned (**dedicated**) or platform-owned (**shared**) (§6). |
| **Gateway** | The `yoal-ai-gateway` process on ingress nodes that serves `ai.<contentDomain>/v1` (§7). |
| **Route name** | The name a client puts in `model`: `<org>/<server>` for a dedicated server, `yoal/<name>` for a shared model, or an **alias** (§7.4). |
| **AI key** | An IAM access key restricted to `ai:invoke` on named models, with rate limits and a budget (§7.2). |
| **Policy** | Gateway behaviour attached to a key or project: moderation, logging, limits (§7.6). |
| **Direct access** | Talking to a dedicated server's native engine API without the gateway (§8). |
| **Model cache** | The content-addressed weight store on each node (§5.4). |

`ai_` prefixes on tables; ids `aim_` (model), `ais_` (server), `aia_` (alias), `aip_` (policy), `aij_` (job).
"Deployment" is not used for model servers, because Yoal already means a release by it.

---

## 4. Tasks and engines

### 4.1 Tasks (AI2)

| Task | Gateway route | Input | Output |
|---|---|---|---|
| `chat` | `/v1/chat/completions`, `/v1/completions`, `/v1/responses` (pass-through only) | messages, optional images | text, tool calls, structured output |
| `embed` | `/v1/embeddings` | text (images for multimodal embedders) | vectors |
| `rerank` | `/v1/rerank` (Cohere/Jina shape) | query + documents | scores |
| `transcribe` | `/v1/audio/transcriptions`, `/v1/audio/translations` | audio | text, segments |
| `speak` | `/v1/audio/speech` | text | audio |
| `read` | `/v1/read` (Yoal) | image or PDF | text, Markdown, blocks with boxes (§9.1) |
| `moderate` | `/v1/moderations` (OpenAI shape) | text and/or images | categories, scores, flagged (§9.2) |
| `detect` | `/v1/images/detect` (Yoal) | image | labelled boxes with scores (§9.2) |

A model declares which tasks it serves. A vision-language model can serve both `chat` and `read`: `read` then
runs a fixed prompt and post-processing in the gateway (§9.1). `/v1/chat/completions` is the universal chat
contract across all engines and provider adapters; `/v1/responses` is **stateless pass-through only** for
upstreams that natively speak it (e.g. OpenAI BYOK in N3, vLLM in N6), returning `400 unsupported_endpoint` on
engines that do not (`llama.cpp`, `anthropic`). Yoal stores no `/v1/responses` conversation state.

### 4.2 Engines (AI3)

Each engine is a driver in `packages/core/src/ai/engines/<name>.ts` (control plane: validation, argument rendering,
readiness, metric names) with a matching renderer in the helper (unit shape). The seam:

```ts
interface InferenceEngine {
  id: 'vllm' | 'llama.cpp' | 'tei' | 'yoal-tasks' | 'whisper' | 'custom';
  tasks: readonly Task[];                       // what it can serve at all
  devices: readonly ('cpu' | 'nvidia' | 'amd' | 'intel')[];
  formats: readonly ('safetensors' | 'gguf' | 'onnx' | 'ctranslate2')[];
  image(version: string, device: Device): ImageRef;  // pinned digest per version and device
  args(model: Model, server: ServerSpec): string[];  // from allowlisted options only (§11.3)
  readiness: { path: string; expect: number };
  protocol: 'openai' | 'tei' | 'yoal-tasks';         // what the gateway translates from
  nativePaths: readonly PathRule[];                  // direct-access allowlist (§8.2)
  metrics?: { queueDepth: string; kvUsage?: string; tokensIn?: string; tokensOut?: string };
  control?: { sleep?: true; loraLoad?: true };       // agent-only admin calls over the unit's socket
}
```

| Engine | Use | Device | Notes |
|---|---|---|---|
| `vllm` | chat, embed, rerank, transcribe, read (VLMs), moderate (guard models) | NVIDIA first; AMD/Intel/CPU later | Image `vllm/vllm-openai` pinned by digest. OpenAI routes, `/v1/rerank`, `/score`, `/pooling`, `/tokenize`. Multi-LoRA. Sleep mode for idle GPUs. One process per model. `/metrics` gives `vllm:num_requests_waiting` and `vllm:kv_cache_usage_perc` (*verify names per version*). |
| `llama.cpp` | chat, embed, rerank | CPU, small NVIDIA/Vulkan | `llama-server`, GGUF, OpenAI-compatible, pinned to a build tag (`server-b13741`). The CPU path for chat, and for embedding and reranking models that TEI needs 3–4 GB for. One server does one task: the driver picks `--embedding`, `--reranking` or chat from the model's `tasks`. Chat slots share one context (`--kv-unified`): `maxModelLen` is what a single request may use, and what all of them share. |
| `tei` | embed, rerank | CPU, NVIDIA | Hugging Face text-embeddings-inference 1.9 (1.7 crashes on CPUs without AVX-512). Native `/embed`, `/rerank`; the gateway translates. |
| `yoal-tasks` | moderate, detect, read (classic OCR) | CPU, NVIDIA (CUDA execution provider) | First-party image: Python + ONNX Runtime + a fixed set of task heads (§4.3). |
| `whisper` | transcribe | CPU | `yoal-whisper`: faster-whisper (MIT) behind an OpenAI-shaped route, with `json`, `verbose_json`, `text`, `srt` and `vtt` answers. A CPU works in 30-second windows, so a short clip costs as much as 30 seconds of audio (12 s on a 2015 Xeon D). GPU transcription uses `vllm`. |
| `custom` | any declared | any | Org-supplied image that declares `protocol` and tasks. Dedicated servers only (§11.4). |

**What the status says (D530).** The agent starts model servers in the background, outside the reconcile pass, so
a download or a crashing engine never holds up apps or the gateway's routes. Its heartbeat carries a `reason` per
server: what a starting one waits for ("Downloading the model"), or why one is not running, read from the unit's
journal (`apps/agent/src/ai-failure.ts`: out of memory, image pull, crash, the engine's last error). The control
plane shows it as `statusReason` and clears it when the server is ready.

Ollama is not an engine (§16): its own model manager would fight the catalogue and cache.

### 4.3 The `yoal-tasks` image (AI3)

Nudity classifiers, nudity detectors and classic OCR are small ONNX models with pre- and post-processing that no
general serving engine does well. `yoal-tasks` is one image, built in this repo and pushed to the platform
registry, with:

- A fixed HTTP contract: `POST /tasks/{classify-image|detect-image|redact-image|ocr|raster-pdf|speak}` taking
  image, PDF or text inputs and returning raw scores, boxes, redacted images, text lines, rasterised page images
  or audio. `GET /healthz`, `GET /metrics`. `speak` takes OpenAI's voice names and `response_format` `wav`
  (default), `mp3`, `opus`, `flac` and `pcm`. Input it cannot read is a 400, never a 500.
- Heads loaded from the mounted model directory by a manifest file (`yoal-task.json`) that names the head, its
  ONNX files, labels and thresholds. New classifier models need a manifest, not new code.
- The base `yoal-tasks` image stays **lean and ONNX-only** (no PyTorch): image classification (ViT/CLIP-style NSFW
  classifiers), YOLO-style detection (NudeNet v3 shape), image redaction (Pillow blur/pixelate), OCR (PP-OCRv5
  detection + recognition in ONNX, via RapidOCR's packaging), Kokoro-82M TTS, and PDF rasterisation (`pypdfium2`,
  Apache-2.0/BSD).
- Heavy PyTorch-based layout heads such as **Docling** (MIT, N4) ship as a separate image variant
  (`yoal-tasks-docling`) selected by the model's catalogue entry, so `yoal-tasks` stays small and fast to
  cold-start.

It is a container image, so Python inside it does not break "Bun everywhere": Yoal's own services stay Bun.

**Threads (D469).** The image sets no fixed `YOAL_CPU_THREADS`. The platform passes it from the server's CPU
claim (`threadsFor` in `engines.ts`); without it, `entrypoint.sh` runs `cpu-threads.sh`, which takes the
container's CPU quota (cgroup v2 `cpu.max`, else v1 `cpu.cfs_quota_us`/`cpu.cfs_period_us`, rounded up), capped
by the CPUs the process may run on (`nproc`), and falls back to 4. `OMP_NUM_THREADS` and `OPENBLAS_NUM_THREADS`
follow it unless set.

---

## 5. Models and the catalogue

### 5.1 The model row (AI4)

```text
ai_models
  id              aim_<hex>
  scope           platform | org
  org_id          NULL for platform
  name            unique per scope, [a-z0-9-.]  e.g. qwen3-8b, nsfw-vit, pp-ocrv5
  tasks_json      ["chat","read"]
  engine          vllm | llama.cpp | tei | yoal-tasks | whisper | custom
  source_json     { kind: hf, repo, revision: <40-hex commit>, files: [{path, sha256, bytes}] }
                | { kind: oci, ref: <registry>/<repo>@sha256:<digest> }
                | { kind: storage, storage, bucket, prefix, files: [...] }     (org models only)
  format          safetensors | gguf | onnx | ctranslate2
  bytes           total weight size
  profile_json    { device: [nvidia|cpu…], minMemoryMb (VRAM or RAM), recommendedGpu?, contextLength,
                    quantization?, cpuThreadsHint? }
  options_json    engine options from the allowlist (§11.3)
  licence_json    { spdx | custom, url, commercialUse: yes|no|conditional, conditions[], attribution?,
                    gated: bool, acceptedBy?, acceptedAt? }
  trust_remote_code   bool (platform scope only; §11.3)
  status          draft | ready | deprecated | blocked
  created_by, created_at
```

`syncCatalogueModels` copies a corrected entry to the enabled model at boot. An entry that moved to another engine
takes its servers along, in place (same name, port and keys), since weights and engine only work as a pair (D531).

The **revision is a commit**, never a branch, and every file has a digest. A model whose files cannot be listed
with digests (some gated repos) is refused until it can. Pickled `.bin`/`.pt` weights are refused; `safetensors`,
`gguf`, `onnx` and `ctranslate2` only (`faster-whisper` uses CTranslate2 `model.bin`, validated by its binary
header rather than Python pickle).

### 5.2 The platform catalogue (AI5)

The platform catalogue ships as a versioned file in the repo (`packages/contracts/src/ai-catalogue.ts`), like
templates (D92). An operator enables entries on Settings → AI; enabling records the licence acceptance (who,
when, which licence version) in the audit log. The first catalogue, chosen for permissive licences (*verify each
card before shipping; licences change*):

| Task | CPU entries | GPU entries |
|---|---|---|
| chat | `Qwen/Qwen3-4B-GGUF` (`Q4_K_M`, 2.5 GB, Apache-2.0, `bc640142c66e`) and `Qwen3-8B-GGUF` (5.0 GB) on `llama.cpp` | Qwen3 8B/30B-A3B (Apache-2.0), `openai/gpt-oss-20b` (Apache-2.0, `6cee5e81ee83`), `google/gemma-4-E2B/E4B-it` (Apache-2.0) on `vllm` |
| embed | `BAAI/bge-small-en-v1.5` (MIT, 134 MB `safetensors`, `5c38ec7c405e`), on `tei`; `Qwen/Qwen3-Embedding-0.6B-GGUF` (`Q8_0`, 0.64 GB, Apache-2.0, `370f27d7550e`) on `llama.cpp` | same on `tei`/`vllm` (`BAAI/bge-m3` ships ONNX/pickle only, no upstream `safetensors`) |
| rerank | `gpustack/bge-reranker-v2-m3-GGUF` (`Q8_0`, 0.64 GB, Apache-2.0, `3093af03b1a6`) on `llama.cpp` | Qwen3-Reranker on `vllm` |
| transcribe | `mobiuslabsgmbh/faster-whisper-large-v3-turbo` (MIT, 1.62 GB `ctranslate2`, `0a363e9161cb`) on `whisper` | `openai/whisper-large-v3-turbo` (MIT, `41f01f3fe87f`) on `vllm` |
| speak | `Kokoro-82M` v1.0 ONNX (Apache-2.0, `1939ad2a8e41` / `kokoro-onnx` v1.0) on `yoal-tasks` (N1 head) | — |
| read | PP-OCRv5 mobile ONNX via RapidOCR (Apache-2.0; detector from `PaddlePaddle/PP-OCRv5_mobile_det_onnx`, `e6f4fa85f00e`) on `yoal-tasks`; `ibm-granite/granite-docling-258M` (Apache-2.0, `cfc93c2fafd4`) on `yoal-tasks-docling` (N4) | `PaddlePaddle/PaddleOCR-VL` (Apache-2.0, custom code), `allenai/olmOCR-2-7B-1025` (Apache-2.0, `7c6fa1611328`) on `vllm` |
| moderate (image) | `onnx-community/nsfw_image_detection-ONNX` (`model_uint8.onnx`, 83 MB, Apache-2.0 from `Falconsai/nsfw_image_detection`, `1ceb3c7fe1e9`) on `yoal-tasks`; `Marqo/nsfw-image-detection-384` (Apache-2.0, 22 MB, needs ONNX export) | `google/shieldgemma-2-4b-it` (Gemma Terms, gated, `eaf60452b5fc`) on `vllm`, opt-in |
| moderate (text) | — | `ibm-granite/granite-guardian-3.2-5b` (Apache-2.0, `d97903719a4f`), Llama Guard 4 (Llama licence) on `vllm`, opt-in |
| detect | `notAI-tech/NudeNet` v3 (**confirmed AGPL-3.0** + YOLOv8n/m): not in the default catalogue; opt-in only after accepting AGPL-3.0 | same |

**Licence traps the catalogue encodes:** Llama's 700M-MAU clause and attribution; Gemma Terms for Gemma 3 and
older; Surya/Marker weights (OpenRAIL-M with a revenue/funding threshold); MinerU's custom licence; GOT-OCR2's
research-only upstream; Ultralytics YOLO's AGPL-3.0 covering trained weights; `dots.ocr`'s attribution clause. A
model with `commercialUse: conditional` shows its conditions on every enable and is never enabled as a shared
model without an operator ticking each condition.

**Default shared model (AI29).** One catalogue entry is enabled on install with no operator step:
`onnx-community/nsfw_image_detection-ONNX` (`onnx/model_uint8.onnx`, 83 MB, Apache-2.0; the `int8` export needs a ConvInteger kernel onnxruntime's CPU provider lacks. Benchmarked in S3/S6 as int8:
24.3 img/s, 301 MB peak RSS, 0.34 s cold start), as the shared model `yoal/nsfw` behind `/v1/moderations`. It
is Apache-2.0, so no conditions need accepting, and it is small enough to run on a shared node. Every org may
call it unless an operator turns it off for the install or for that org. It is placed on the `default` pool as a
platform claim (CAPACITY RA1), one copy, with **`idle.mode: stop`** by default (starts on first
`/v1/moderations` call and stops after idle timeout, so a fresh install that never uses AI burns zero resident
RAM; operators can switch it to `always`). The gateway gives each org a small concurrency share of it (§11.2),
so one org's upload burst cannot starve the others.

### 5.3 Org models and adapters

An org may register its own model (`scope: org`) from a Hugging Face repo at a commit (with an org secret holding
an HF token for gated repos), an OCI artifact in its registry repository, or a prefix in one of its buckets
(fine-tuned weights). Org models run only on that org's dedicated servers. **LoRA adapters** are model rows with
`base: aim_…`; a vLLM server lists the adapters it loads (`--lora-modules`, `--max-loras`), and each adapter is
addressable as its own route name (`<org>/<server>:<adapter>`).

### 5.4 The model cache (AI6)

- Each node keeps `/var/lib/yoal/models/<sha256-of-manifest>/`, holding the files of one model revision. The
  agent fills it, verifies every file digest, then marks it complete with an atomic rename. The model container
  gets the directory **read-only**; it never downloads.
- Sources: Hugging Face over HTTPS directly from each node's agent (with the org's token if gated) for platform
  and org models, or a Yoal bucket for org models. OCI artifacts from the platform registry (`source.kind: oci`)
  stay supported as an optional org-model source in N5 rather than a platform weight mirror, keeping multi-GB
  model blobs out of `zot` storage.
- Directories are shared between servers only for **platform** models. An org model's directory is mounted only
  into that org's servers and is deleted when its last server is gone.
- The cache is a disk claim in the CAPACITY ledger (RA12) on the node's chosen disk. Placement prefers a node that
  already holds the weights (§6.2). GC is LRU over unreferenced directories, behind a per-node cap
  (`ai.cacheMaxBytes`, default 30% of the disk).
- The agent reports cache contents on the heartbeat (`aiModelCache: [{manifest, bytes, lastUsed}]`).

---

## 6. Model servers

### 6.1 The server row (AI7)

```text
ai_servers
  id              ais_<hex>
  scope           dedicated | shared
  org_id          NULL for shared
  project_id      optional (for attachment and showback)
  name            unique per org
  model_id        aim_…           adapters_json [aim_…]
  engine_version  pinned engine release (image digest per device comes from the driver)
  device_json     { kind: cpu } | { kind: gpu, count, vendor?, model?, minMemoryMb? }   (CAPACITY RA11 request)
  resources_json  { memoryMb, cpuMillis }     (host side; vLLM wants RAM for sleep level 1 and swap)
  copies          1..n       placement_json (CAPACITY placement policy, inherited)
  idle_json       { mode: always | sleep | stop, afterSeconds }
  limits_json     { maxConcurrency, maxModelLen?, maxBatchTokens? }
  direct_json     { private: bool, public: bool, host? }       (§8)
  status          pending | pulling | starting | ready | sleeping | stopped | failed
  status_reason, created_by, created_at
```

### 6.2 Placement and hand-over

`CapacityService.place` (CAPACITY RA8) gets a new kind `aiServer`. The request vector is memory, CPU, the model
cache bytes on a disk, and the GPU request (RA11). Two extra filters: the engine supports the node's device
(`gpu-cdi` capability for NVIDIA containers), and the GPU's memory is at least the model's `minMemoryMb`. Scoring
prefers nodes whose cache already holds the weights (a 60 GB pull is minutes; a warm cache is seconds).

GPU hand-over is exactly CAPACITY §8.2: `AddDevice=nvidia.com/gpu=<uuid>` via CDI for the Quadlet container, the
device resolved by the helper from its own inventory (D43). Until A7 ships, model servers run CPU-only.

### 6.3 The unit (AI8)

Desired state gains `aiServers[]` beside `brokers`; the helper renders `renderAiServerUnit` (Quadlet) with:

- The engine image by digest; `ReadOnly=true`; `UserNS=auto`; the model directory mounted read-only at
  `/models/<name>`; a tmpfs for engine scratch; `ShmSize` from the driver (vLLM needs shared memory for tensor
  parallelism, *S2 settles IPC under rootless Podman*).
- **No egress**: an internal Podman network with no gateway, or no network plus a Unix socket where the engine
  supports one. The engine listens on a ledger-allocated loopback port (D225) published only to the host.
  `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`.
- Engine admin routes (vLLM `/sleep`, `/wake_up`, LoRA load/unload) enabled only where the driver needs them, and
  reachable only from the agent on the host port; the gateway and direct paths filter them (§8.2).
- A readiness probe from the driver; the agent reports `ready` only after a one-token (or one-image) smoke call.

### 6.4 Shared and dedicated (AI9)

| | Dedicated | Shared |
|---|---|---|
| Owner | an org (optionally a project) | the platform |
| Models | org or platform models | platform models only |
| Placement | the org's pool or grant (CAPACITY RA3–RA6) | a platform pool, claims of kind `platform` |
| Callers | that org's keys and workloads | any org the operator enables, via the gateway only |
| Direct access | yes (§8) | never |
| Custom engines, `trust_remote_code` | allowed (org's risk, its own sandbox) | never |
| Fairness | the org's problem | per-org fair queueing at the gateway, prefix-cache salting (§11.2) |
| Usage shown as | GPU/CPU-hours + gateway tokens | gateway tokens, images, pages, seconds |

Dedicated servers ship in N1. The shared mechanism ships with the gateway in N2, because the default shared
nudity model (AI29) needs it; other shared models (embeddings, OCR, small chat) are an operator choice from N5.
Whether shared **chat** models on CPU are worth offering at all is still open (§17.2).

### 6.5 Idle, sleep and cold start (AI10)

RAM on CPU nodes and VRAM on GPU nodes are both scarce. `idle.mode`:

- `always`: stays loaded.
- `stop` **(ships in N2, default for `yoal/nsfw` and CPU servers)**: after `afterSeconds` (default 600–900 s)
  with no requests, the unit stops and its memory/GPU claim is released to a `standby` claim that may be taken by
  others; the next gateway request starts it and holds the request up to `coldStartTimeoutSeconds` (default 90 s)
  before returning `503 model_starting` with a `Retry-After`. The node knows its sleeping servers from
  `aiStandby` in its desired state: it keeps their engine image through the hourly image prune and their weights
  in the cache, and fetches both weights and task manifest ahead of the first request (not for the built-in
  `yoal/nsfw` before its first use). Waking is then a container start: seconds for ONNX and small GGUF models. A
  server that failed to start goes to sleep as well, so the next request tries it afresh.
- **A removed node (D533).** Model servers hold no data, so they do not block removing a node: they are placed on
  another one, or marked `failed` with the reason and tried again on every maintenance pass.
- `sleep` **(vLLM GPU, ships in N6)**: after `afterSeconds` with no requests, the agent calls `/sleep?level=1`
  (weights to host RAM, KV cache freed). The gateway wakes it on the next request and holds that request until
  `/wake_up` returns (seconds, S2 measures). The GPU claim is kept: sleeping frees memory for nothing else in the
  first cut, because CAPACITY does not share GPUs.

GPU sharing by sleep-swapping two models on one GPU, MIG and time-slicing wait for CAPACITY's child devices.

---

## 7. The gateway

### 7.1 Shape and placement (AI11)

`yoal-ai-gateway` is a pure-HTTP/JSON Bun process (`apps/ai-gateway`) run as a platform unit on **`ingress`
nodes only**. It is not inside the agent (inference traffic is long-lived streaming, and an agent restart must not
drop it), and it does not run on model-server worker nodes: keeping it on `ingress` nodes isolates decrypted BYOK
provider keys and outbound provider egress to ingress, keeps per-key rate-limit buckets tight, and respects
CAPACITY RA4 (dedicated org pool nodes never run multi-tenant platform services). Workloads that genuinely want
zero extra hop use private direct access (§8).

- **Public**: Caddy routes `ai.<contentDomain>` to the gateway's Unix socket, with response buffering off and
  long timeouts for SSE. The base URL is `https://ai.<contentDomain>/v1`.
- **Private**: workloads get a loopback service endpoint (CLUSTERING §4.3) to the ingress gateway over the
  overlay, injected as `YOAL_AI_URL`. Traffic stays on the overlay.
- **Upstreams**: the gateway reaches model server copies on their nodes through the same loopback/overlay
  endpoints, never across the public internet.
- **No media parsing in the gateway**: `yoal-ai-gateway` never decodes untrusted PDFs or images; it only enforces
  byte-size/MIME guards and streams raw bytes to sandboxed, no-egress model containers (§4.3, §9.1).
- **Process and unit**: the code lives in `apps/ai-gateway` but ships inside the agent binary as
  `yoal-agent ai-gateway`, like `yoal-mail`. `yoal-ai-gateway.service` (`scripts/systemd/ai-gateway.ts`) is
  static, never enabled: while a node's desired state carries `aiGateway`, its agent calls the helper's fixed
  `POST /v1/ai-gateway/start` verb, which writes the unit and starts it, and `/stop` when the gateway leaves.
  It runs as `yoal` with group `caddy`, so Caddy can dial the socket. It reads the node token from
  `/etc/yoal/agent.env` or `node.json`, and reaches the control plane over its unix socket on the edge node.
  Agent updates `try-restart` it.
- **Runtime tuning**: set `BUN_CONFIG_MAX_HTTP_REQUESTS=2048` (or higher) on the `yoal-ai-gateway` unit (S4
  caught that Bun's default 256 caps concurrent outbound streams).
- **Config**: the agent writes the gateway's state (routes, copies, key digests and limits, policies) to a local
  file from desired state and signals a reload. If the control plane is down, the gateway keeps serving the last
  state; a key revoked while the control plane is down stays valid until it is back (the same bound as every
  other desired-state change).

**Slow answers and Cloudflare (D532).** Cloudflare ends a request that stays silent for 100 seconds, and a small CPU
can need longer to read a long prompt. For a request that came through Cloudflare (`cf-ray`), the gateway starts the
reply after 80 seconds: spaces in front of JSON, comment lines in an event stream. A failure after that point is an
error body with status 200. Speech and images are binary and cannot start early; everyone else keeps exact statuses.

**Errors (D532).** An engine's 4xx becomes `invalid_request` with the engine's own sentence, media that cannot be
fetched or read is a 400 `invalid_media`, and only a server that is really down is `model_unavailable`.

### 7.2 Authentication (AI12)

Three credentials, all checked in the gateway against hashes from desired state, never by calling the control
plane per request:

1. **AI keys**: IAM `access_keys` rows whose restriction is `ai:invoke` limited to route names (new IAM scope
   type `aiModel`, wildcards per org). Created on AI → Keys or `yoal ai keys create`; a step-up action
   (STEP-UP.md) like any key. Optional CIDRs and expiry as today. A leaked AI key can call models and nothing
   else. AI keys are ordinary `access_keys` rows but are issued with the prefix `yoal_ai_` (the table already
   stores `prefix`), so secret scanners, logs and people can tell an AI key from a full API key at a glance
   without a second key store.
2. **Project attachment**: attaching AI to a project mints a project-scoped AI key and injects `YOAL_AI_URL`,
   `YOAL_AI_KEY`, and, when asked, `OPENAI_BASE_URL`/`OPENAI_API_KEY` so unmodified OpenAI SDK code works. Same
   precedent as per-project storage keys.
3. **Workload identity**: a workload's JWT (D184) with audience `ai`, from `YOAL_TOKEN_FILE` or the loopback
   metadata endpoint. Keyless, rotated hourly; for code that can refresh a bearer token.

Requests carry the caller's org, project and key into usage and logs. A shared model checks that the operator
enabled it for the caller's org.

### 7.3 Routing (AI13)

- `model` resolves to a route name: `<org>/<server>`, `<org>/<server>:<adapter>`, `yoal/<shared-model>`, or an
  alias. A bare name resolves inside the caller's org first, then shared models. `GET /v1/models` lists only what
  the key may call.
- Among ready copies, the gateway picks by least outstanding requests, weighted by the engine's queue depth
  metric scraped every 2 s. Requests with the same `user`/`session` header prefer the same copy, so prefix caches
  hit.
- A copy that cannot be reached is ejected for 30 s. One that answers with a 5xx is ejected only while another ready
  copy can take over: an engine that answers is alive, and resting the only copy would take the model from everyone
  (D536). Streaming requests are never retried after the first byte.
- The task decides the translation: `openai` engines pass through; `tei` and `yoal-tasks` are translated to and
  from the OpenAI or Yoal shapes in the gateway.

### 7.4 Aliases and fallbacks (AI14)

An **alias** (`aia_`) is an org-level name with an ordered list of targets, optional weights, and a fallback rule
(`on: [unavailable, overloaded, timeout]`). `chat-default → [acme/qwen3-30b, yoal/qwen3-8b]` lets an app keep one
model name while servers change, and lets a dedicated server overflow into a shared model.

### 7.4.2 Exact-match response cache (D506)

Each alias has an opt-in exact-match response cache (`cache: { enabled, ttlSeconds }`, **off by default**, default
TTL 300 s, range 1–604,800 s). When enabled on an alias:

- **Eligibility**: only deterministic, non-streaming requests on `/v1/chat/completions`, `/v1/completions`,
  `/v1/responses`, `/v1/embeddings` and `/v1/rerank`. Text generation requests require `temperature: 0`, or an
  integer `seed` when the upstream target honours `seed` (`openai-compatible` providers and local `openai` engines;
  never Anthropic, which drops `seed`). Requests declaring `tools` or `functions` (or responses containing tool
  calls) are never cached.
- **Key & isolation**: SHA-256 of `(v, orgId, aliasId, aliasRoute, targetRoutes, path, normalisedParams)` where
  non-semantic fields (`model`, `stream`, `stream_options`, `user`) are stripped, single-part text content arrays
  normalise to strings, `stop` strings normalise to arrays, `n: 1` is canonicalised, and object keys are sorted.
  Storage keys are prefixed with `orgId` and checked on read: entries are **never** shared across organisations.
  Reloading desired state invalidates cached entries for any alias that disables caching or changes targets/TTL.
- **Bounded store**: in-memory LRU with a byte cap (`YOAL_AI_GATEWAY_CACHE_MAX_BYTES`, default 64 MiB; per-entry
  cap 2 MiB; entry cap 10,000), plus an optional bounded SQLite backing store (`YOAL_AI_GATEWAY_CACHE_PATH`) for
  persistence across restarts or sharing on a host.
- **Policy, limits & headers**: authentication, key model allowlists, request size guards, input moderation
  (`block`/`flag`), rate limits and daily/monthly budgets run on cache hits just as on misses. A cache hit skips
  the upstream, settles zero upstream tokens against TPM/budgets, records `requests + 1` and `cache_hits + 1` with
  zero token cost in `ai_usage_hourly`, and returns `x-yoal-cache: hit` (eligible misses return
  `x-yoal-cache: miss`).

### 7.4.1 Provider connections (AI30)

Without a GPU, a CPU node runs small chat models only; anything larger comes from an outside provider. A
**provider connection** (`aipc_`) is an org resource holding a provider kind, a base URL and the org's API key as
an org secret (write-only, never shown again, never over MCP):

| Kind | Adapter |
|---|---|
| `openai-compatible` | Pass-through: OpenAI, OpenRouter, Groq, Together, Mistral, a vLLM elsewhere, any `/v1` |
| `anthropic` | Translates OpenAI chat/completions ⇄ Anthropic Messages (streaming, tools, images, usage) |

A connection exposes its models under route names `<org>/<connection>/<provider-model>` (for example
`acme/openai/gpt-…`), with an optional allowlist of provider models, and they can be alias targets like any other
route (`chat-default → [acme/qwen3-4b, acme/anthropic/claude-…]`). Keys, limits, budgets, policies (moderation
included) and the usage ledger apply exactly as for Yoal-hosted models; usage is read from the provider's response.
Egress goes from the gateway node to the provider's host only (an allowlist built from the connections), and the
provider key is decrypted only in the gateway's memory. Bodies are never logged by default, the same as for local
models. The usage page shows tokens per provider so an org can compare against its provider bill; Yoal does not
price them.

### 7.5 Limits and usage (AI15–AI16)

**Limits** per key, project and org: requests per minute, tokens per minute, concurrent requests, and a daily or
monthly budget in tokens (or images, pages, audio seconds for non-text tasks). Before a text request the gateway
reserves `estimated input + max_tokens` against the token buckets and settles the real count after. Over-limit
returns 429 with OpenAI-style `x-ratelimit-*` headers.

**Shared windows across gateways (D460).** RPM and TPM count in fixed one-minute windows aligned to the clock
(`windowStart = floor(now / 60 000) * 60 000`), so every gateway counts the same minute. With one live ingress
gateway the full limit applies locally. With more, each gateway posts its own per-bucket counts for the current
window every 2 s (`YOAL_AI_GATEWAY_LIMIT_SYNC_MS`) to `POST /api/agent/ai/limit-windows` with its node token; the
control plane upserts them into `ai_limit_windows (window_start, bucket_id, gateway_id, requests, tokens)` (the
gateway id is the authenticated node, rows older than five minutes are pruned on write) and answers with the summed
counts of the **other** gateways for that window. While the last successful sync is fresh (6 s, three syncs), the
gateway enforces the **full** RPM/TPM limit against its own counts plus its peers'; traffic between two syncs can
over-admit by at most what the other gateways accept in 2 s. When the sync is stale or failing (the control plane
is unreachable), each gateway falls back to `limit / gatewayCount` on its own counts, which can only under-admit.
**Concurrency stays per gateway** at `maxConcurrency / gatewayCount` (at least 1): in-flight counts change far
faster than a 2 s sync could follow. A reload that changes the live gateway count updates the limiter in place, so
windows, budgets and in-flight counts survive. AI → Keys says so when more than one gateway is live and shows each
key's in-flight limit per gateway.

**Budgets** are reconciled exactly from the usage ledger (`spent*` per key in the gateway's desired state, per UTC
day and month) and enforced from it plus what this gateway has served that the ledger does not hold yet: usage since
the last flush, and usage flushed but not yet reconciled. A successful usage flush moves the first to the second; a
reload whose reconciled spend for the key changed clears the second, so local usage is never counted twice. Monthly
budgets count the same local usage as daily ones. Reconciled numbers loaded on an earlier UTC day (or month) are
not applied to the new one.

**Budget notices (D461).** When usage is ingested, the control plane checks each key it touched: once the key's
spend in the current UTC day or month crosses **80%** of its daily token, monthly token or daily request budget, it
sends one `ai.budget` notification (warning) to the org members who hold `ai:read`, and one more (critical) at
**100%**, when calls start getting `budget_exhausted`. `ai_budget_alerts (key_id, budget, period_start, threshold)`
keeps it to one per key, budget, period and threshold; jumping straight past 100% sends only the "ran out" notice.
The notice links to AI → Usage for that key. Email and push follow each person's preferences for the `ai.budget`
topic (in-app and email on by default, docs/NOTIFICATIONS.md §3.3).

**Usage page (D462).** AI → Usage shows, per key with a budget or recent traffic, today against the daily budget,
this month against the monthly budget and requests today against the daily request budget (amber from 80%, red
from 100%), a 30-day daily token trend, and a "Budget refusals" link to AI → Logs filtered to that key's
`budget_exhausted` request lines (`@ai.key:<id> @error.code:budget_exhausted`).

**Usage**: the gateway reads `usage` from every response. For streaming, it sets
`stream_options.include_usage=true` on the upstream request and drops the extra usage chunk when the client did not
ask for it. Counters flush every 10 s to the local agent, which batches them to the control plane:

```text
ai_usage_hourly
  hour, org_id, project_id, key_id, route (model name), task
  requests, errors, cache_hits, input_tokens, output_tokens, cached_tokens,
  images, pages, audio_seconds, latency_ms_sum, ttft_ms_sum
```

Plus `ai_server_hours` (GPU-hours and CPU-hours per server per hour) from the CAPACITY claims. Quotas register
counters (`aiTokensPerDay`, `aiServers`, `aiGpus`) through `quota.registerCounter`. Settings → Usage & limits gains an AI
section; showback joins CAPACITY A8.

### 7.6 Policies (AI17)

A **policy** (`aip_`) attaches to a key, project or org (nearest wins, field by field):

- `moderation.input`: run a `moderate` model on the input of chat, completions and responses; `block` (400 with the
  categories), `flag` (response headers) or `off`. A local model checks the images; a provider's moderation model also
  checks the text. With `block`, input that could not be checked is refused (D536): 503 `moderation_unavailable` when
  the model is missing or down, 400 `invalid_media` for an unreadable image or more than `maxImages`. With `flag` it
  goes through.
- `moderation.output` is stored but **not built**: nothing checks answers yet, and the dashboard does not offer it.
- `logging`: `off` (default), `metadata` (route, tokens, latency, status), or `full` (bodies, into the org's Logs
  Explorer stream with its retention; never for shared models unless the org turns it on for itself). Bodies are
  never logged by default.
- `limits`: the §7.5 limits.
- `maxRequestBytes`, `maxImages`, `maxPdfPages`: request size guards (defaults: 20 MB body, 10 images, 50 pages
  synchronous; larger goes to a job, §9.4).

### 7.7 What the gateway returns on failure

OpenAI-shaped errors (`{error: {message, type, code}}`) with Yoal codes: `model_not_found`, `model_not_allowed`,
`model_starting` (503 + `Retry-After`), `model_unavailable`, `unsupported_endpoint`, `rate_limited`,
`budget_exhausted`, `moderation_blocked`, `moderation_unavailable`, `unsupported_input` (an image or audio for a model
that takes none), `invalid_media`, `request_too_large`. Every response carries `x-yoal-request-id` and
`x-yoal-copy` (copy id, not node name; node names are not shown to org members, CAPACITY §10.5); cache-eligible
alias requests also carry `x-yoal-cache: hit|miss`.

### 7.8 Logs (D294)

**Built 2026-12-07.** Three kinds of line say why AI did not work, all in the Logs Explorer under the `ai` scope
kind (docs/LOGS.md §5):

| Lines | Scope | Who writes them |
|---|---|---|
| A model server's stdout and stderr: engine start-up, image pull errors, out-of-memory kills | `ai:<ais_…>` (stream `server`) | The agent drains the unit's journal like any workload; the control plane stores `ais_` ids as records instead of dropping them |
| Why the node could not start it: weights fetch failed, unit failed, readiness not answering yet, running | `ai:<ais_…>` (source `system`) | The agent, once per change (a failure retried every minute is said once) |
| Gateway request lines | `ai:<ais_…>` (stream `gateway`) when the request reached that org's dedicated server, else `ai:<orgId>` (named `gateway`) | `yoal-ai-gateway`, posted every 2 s to `POST /api/agent/log-records` with target `{kind: 'ai', orgId, serverId?}`; only an ingress node may post one |

**What a request line holds.** Source `access`, severity from the status (5xx error, 4xx warn), body
`POST /v1/chat/completions 502 model_unavailable 1234ms model=<route>: <message>`, and attributes `http.method`,
`http.route`, `http.status`, `duration_ms`, `ai.model`, `ai.route`, `ai.task`, `ai.server`, `ai.provider`, `ai.copy`,
`ai.key`, `ai.project`, `ai.direct`, `error.code`, `error.message` (the gateway's or the engine's error message),
`ai.upstream_error` (a connection error or timeout) and `ai.fallbacks` (`route:status` of targets that failed before
a fallback answered). The request id is the `x-yoal-request-id` header.

**Policy.** Every failed request (4xx and 5xx) is shipped, with metadata only, whatever the policy says: failures
are what an org needs to debug, and they carry no prompt. Successful requests are shipped only under `logging:
metadata` or `full` (§7.6), and the request body (attribute `ai.request`, cut to 4 KB) only under `full`. Requests
refused before the key is known (401) have no org and are not shipped.

**Operator journal.** The gateway writes one JSON object per line to journald, which the platform unit drain ships
as `unit:yoal-ai-gateway` on the node's `platform` scope (platform admins only): `request_failed` (every 5xx, with
org, route, server, copy, code, message and upstream error), `upstream_failed` (an engine or provider call threw;
the copy is ejected for 30 s), `wake_request_failed`, `wake_timeout`, `state_invalid` (the agent's state file did not
parse; the gateway keeps serving the last good one), `state_loaded`, `usage_flush_failed` and `log_flush_failed`.
These lines never hold request bodies, prompts or keys. A **shared** model server's own output also goes to the
platform scope (stream `ai-server:<id>`), because it has no tenant.

**Where to look.** AI → Logs shows the org's gateway lines and every dedicated server together; each server page
has its own Logs panel; `yoal logs ai:<server>` and `yoal logs ai:gateway` read the same scopes. Reading needs
`logs:read` on the server (by its own grant or its project's) or, for `ai:gateway`, on the org together with
`ai:read`.

---

## 8. Direct access

### 8.1 Why and when (AI19)

Advanced users want what a gateway hides: vLLM's `/tokenize`, `/pooling`, `/score`, sampling parameters the
gateway does not know, TEI's native `/embed` with truncation options, the raw scores and boxes from `yoal-tasks`,
or no extra hop at all. Direct access gives that for **dedicated servers only**.

- **Private** (`direct.private`): the server appears as a loopback service endpoint in the org's workloads that
  attach it (`YOAL_AI_<NAME>_URL`), mTLS over the overlay. No key needed beyond the network path, the same trust
  as a database attachment.
- **Public** (`direct.public`): `https://ais-<id>.<contentDomain>` (D535), Caddy → the gateway,
  which checks an AI key that may use this server and the path allowlist. One label deep and hyphenated, so the
  content domain's wildcard certificate (and Cloudflare's) covers it. Off by
  default; turning it on is a step-up action and never an MCP tool, like `database:expose`.

Direct traffic is not counted in tokens (Yoal does not parse it); it is counted in requests and bytes at Caddy,
and the server's GPU-hours count as always.

### 8.2 Path allowlists (AI20)

Each engine driver lists the native paths direct access may reach. For vLLM: the OpenAI routes, `/tokenize`,
`/detokenize`, `/pooling`, `/score`, `/rerank`, `/v1/models`, `/health`, `/metrics` (private only). Never:
`/sleep`, `/wake_up`, LoRA load/unload, `/collective_rpc`, `/reset_prefix_cache`, or any route that dev mode
(`VLLM_SERVER_DEV_MODE`) adds. Public direct access enforces this allowlist in Caddy; private direct access also
passes through a tiny host-local path filter (or keeps admin routes disabled/host-socket-only) so workloads on
the overlay cannot invoke agent-only lifecycle endpoints. Adapters and sleep are Yoal operations
(`yoal ai servers adapters add`), carried out by the agent.

### 8.3 Raw containers stay possible

Once CAPACITY A7 ships, any org can also run any engine as an ordinary container app with `gpus: {count: 1}`.
That is the fully unmanaged path: Yoal does not know it is a model. Model servers exist for what that path lacks:
weights fetched and pinned for you, no egress, sleep and cold start, the gateway, and per-model usage.

---

## 9. Reading and moderation

### 9.1 `/v1/read` (AI21)

```http
POST /v1/read
{ "model": "pp-ocrv5",                      // or a VLM route, or the alias "read-default"
  "input": { "url": "https://…" } | { "data": "<base64>", "mime": "application/pdf" }
         | { "object": "yoal://<storage>/<bucket>/<key>" },
  "pages": "1-5",
  "output": ["text", "markdown", "blocks"],
  "languages": ["en"] }
→ { "pages": [ { "index": 1, "width": 1240, "height": 1754,
                 "text": "…", "markdown": "…",
                 "blocks": [ { "type": "line|paragraph|table|figure", "text": "…",
                               "box": [x0,y0,x1,y1], "confidence": 0.97 } ] } ],
    "usage": { "pages": 5 } }
```

- `yoal-tasks` OCR models rasterise PDFs inside the sandboxed container and return lines with boxes; `markdown`
  comes from line grouping (and from the separate `yoal-tasks-docling` image in N4).
- A VLM route (`PaddleOCR-VL`, `olmOCR-2`, `granite-docling`, N6) is driven by a fixed per-model prompt the
  catalogue holds; PDF rasterisation still happens in a sandboxed `yoal-tasks` raster head (never inside
  `yoal-ai-gateway`), and the gateway fans out the resulting page images in parallel up to the server's
  concurrency.
- `yoal://` inputs are read by the gateway with the caller's project storage grant, so large files never pass
  through the client. External URLs are fetched by the gateway with the egress guard (no private addresses), size
  and time caps.

### 9.2 `/v1/moderations` and `/v1/images/detect` (AI22)

`/v1/moderations` keeps OpenAI's request and response shape (text and `image_url` inputs; `results[].flagged`,
`categories`, `category_scores`), so existing client code works. Rules:

- Each moderation model declares which categories it can actually judge, and the response includes **only those
  categories**, plus `x-yoal-categories` listing them. An NSFW image classifier reports `sexual` (and its own
  `nudity` extension); it never reports `sexual/minors` (§9.3).
- `flagged` uses the policy's thresholds (default per model, overridable per policy).
- Yoal extensions live under `yoal` in each result: raw labels and scores from the model.

`/v1/images/detect` returns labelled boxes from a detection head (`{label, score, box}`), for blurring or cropping
regions. `/v1/images/redact` (blur or pixelate detected labels, return the image) follows in N4 and runs inside
the sandboxed `yoal-tasks` container alongside detection, never inside the gateway.

### 9.3 What moderation is not

- Nudity and NSFW classifiers judge adult content. They are not CSAM detectors, and age estimation from images is
  not reliable enough to act on. Yoal never returns `sexual/minors` from them and the docs say so plainly.
  Operators with legal duties to detect CSAM need a hash-matching service; Yoal can call one as a policy hook in a
  later phase, but does not ship one.
- Scores are probabilities with error rates; the docs give each catalogue model's published or measured
  precision/recall and recommend human review for enforcement actions.

### 9.4 Jobs and uploads (AI23–AI24)

- **Async jobs** (`POST /api/v1/ai/jobs`, `aij_`): many PDFs, images or recordings through one model. The input is
  a list of `yoal://<storage>/<bucket>/<key>` objects, HTTPS URLs or small inline payloads, checked against the
  caller's storage permissions when the job is created. Results are JSON lines on the job (`yoal ai jobs results
  <id>`, or its page), and also `<job id>.jsonl` under `outputPrefix` when one is given. One job holds up to 16 MB of
  results; it stops there and says so. Finished jobs are kept 30 days.
- **Upload rules**: an event rule (EVENTS.md) on `object-create` can target a built-in **AI action** instead of
  only a queue: `moderate`, `read` or `detect` with a model, writing the result to object tags/metadata, a sidecar
  `<key>.yoal-ai.json`, and/or a queue message for the app; `moderate` can also move a flagged object to a
  quarantine prefix (or promote approved objects from a private staging prefix, since S3 copy+delete is not
  atomic and direct reads before quarantine completes are otherwise possible). At-least-once with dedupe on the
  object's ETag, as event delivery is today.
- **The worker (D534)**: `core/src/ai/work.ts`, ticked by the primary control plane. It takes at most one job and
  two upload checks per org at a time (two and four in all), calls the public gateway with a 15-minute workload
  token for the org, so model access, limits and usage are the gateway's, and tries again while a model is busy or
  waking. Each result is stored as it comes, so a restart goes on where it stopped. An upload is moved only if it is
  still the file that was checked (`x-amz-copy-source-if-match`). Creating a rule needs `storage:update`.

---

## 10. Integration with the rest of Yoal

| Area | What changes |
|---|---|
| **Functions** | New stateless binding type `ai` (FUNCTIONS.md §4.5): `env.AI.run(model, input)` for any task, plus `env.AI.fetch` and `env.AI.models()`. Attaching the gateway to a function project is enough; `"ai": { "binding": "AI" }` in the wrangler config names it. Resolver in `core/src/function-bindings/ai.ts`, renderer in `agent/src/function-bindings/ai.ts` pointing at the ingress gateway over the overlay endpoint with the project's AI key. Replaces "Workers AI: not offered". |
| **Apps** | "Attach AI" on a project (§7.2) and per-server attachment for direct access (§8.1). Blueprint keys `ai.servers[]`, `ai.attach`. |
| **Capacity** | Kind `aiServer` in the ledger; GPU claims (RA11); cache disk claims (RA12); platform claims for shared models. AI servers appear on the Capacity page and a project's Resources tab. |
| **Assistant** | Provider `yoal` = a shared model or an org's alias through the gateway, so an install with a GPU needs no outside LLM. |
| **Registry** | `yoal-tasks` and `yoal-tasks-docling` images published to public GHCR packages by `.github/workflows/yoal-tasks-images.yml` (immutable tags; the tag is the engine's `defaultVersion`, and each image is smoke-tested under the helper's sandbox first); optional org-uploaded OCI model artifacts in N5 (§5.4). Model containers run with a read-only root, a `noexec` `/tmp` and `UserNS=auto`, so the agent makes the weight cache world-readable (0755/0644) and `yoal-tasks` loads espeak-ng in place instead of from a `/tmp` copy. |
| **Events and queues** | AI actions on storage rules (§9.4). |
| **Logs** | Built (§7.8, D294): failed gateway requests always (metadata only), successful ones and bodies per policy, model server output and the agent's start-up lines, all under the `ai` scope; operator lines in `unit:yoal-ai-gateway`. |
| **Metrics and alerts** | Per server: queue depth, KV-cache use, tokens/s, TTFT, cold starts, OOMs. Alerts: `ai_server_failing`, `ai_gpu_missing` (from CAPACITY), `ai_queue_saturated`, `ai_budget_near` (80% of a budget). |
| **Templates** | Later: an Open WebUI template wired to the org's AI key, as a demo and a chat UI for teams. |
| **Kubernetes** | None. Tenant clusters that want KServe/llm-d use a dedicated GPU node through CAPACITY. |

---

## 11. Security and tenancy

### 11.1 Isolation of model servers

Rootless containers with `UserNS=auto`, read-only root and weights, no egress (§6.3), one model directory each,
and the engine's admin routes reachable only from the host. A model server cannot reach the control plane, other
tenants' networks or the internet. The gateway is the only thing that talks to shared servers.

### 11.2 Shared servers between tenants (AI18)

- **Prefix-cache side channel.** A shared vLLM's prefix cache lets one tenant infer another's prompts from timing.
  The gateway sets vLLM's per-request `cache_salt` to a hash of the org id, so caches are only reused within an
  org (*verify the field on the pinned version; S4*).
- **Fairness.** vLLM schedules first-come; it knows nothing about orgs. The gateway keeps a per-copy concurrency
  budget and a weighted fair queue per org, so one org's burst waits behind its own requests. vLLM's `priority`
  scheduling is used only for platform tiers if the operator configures them.
- **No bodies stored** for shared models unless the org turns on `full` logging for itself.
- **Licences**: hosting a model for third parties is a different act from running it for yourself. Shared models
  require the operator to accept the licence's conditions explicitly (§5.2).

### 11.3 Engine options and remote code

Engine arguments come only from a per-engine allowlist (`max_model_len`, `gpu_memory_utilization`,
`max_num_seqs`, quantization, dtype, `enable_prefix_caching`, tool-call parser, reasoning parser, chat template from
the model's own files…). Paths, `--trust-remote-code`, plugins and anything that loads code are not settable by
orgs. `trust_remote_code` exists only on platform models an operator reviewed, and those servers still run with no
egress.

### 11.4 Custom engines

`custom` images run on dedicated servers only, with the same unit hardening, no egress, and the model directory
read-only. They are the org's code on the org's hardware: the same trust as a container app.

### 11.5 Inputs the gateway fetches

URL inputs (images, PDFs, audio) go through the same egress guard as functions' `internet` service: no private,
loopback or link-local addresses, a size cap and a time cap. `yoal://` inputs require the caller's grant on that
bucket.

### 11.6 MCP (AI25)

Within CLUSTERING §12.4 and the credential rules:

- Read tools: list models, servers, aliases, usage, server status.
- Write tools: create, update, restart, sleep and delete a **dedicated** model server; create and delete aliases;
  `ai_run` for a short playground-style call (bounded `max_tokens`, counted like any call).
- Never over MCP: key creation or reveal, public direct access, enabling shared models or accepting licences
  (operator acts), placement and GPU pinning, purging cached weights.

### 11.7 Permissions (AI26)

`ai:read`, `ai:invoke`, `aiServer:create|update|delete`, `aiServer:expose` (step-up, `tokens: session-only`, never
MCP), `aiModel:create|delete` (org models), `aiPolicy:update`, and platform `platform:ai` (catalogue, shared
models, licence acceptance). New IAM scope types `aiModel` and `aiServer`.

---

## 12. Surfaces

- **Dashboard → AI** (sidebar section): **Playground** (chat with streaming, drop an image for moderation/detect,
  drop a PDF for read; shows the request as curl and OpenAI SDK code), **Models** (catalogue + org models, licence
  badges, hardware fit), **Servers** (status, copies, GPU, cold start, queue depth, logs, direct access),
  **Keys** (AI keys with limits), **Aliases**, **Policies**, **Usage** (by project, key, model; CSV).
  Settings → AI (operator): enable catalogue entries, shared models and their pool, cache size, gateway hosts.
- **Hardware badges (D463).** Every model picker (the route picker used by Playground, Aliases, Keys,
  Policies and Automation; the Catalogue; the new-server form) shows where a route runs and roughly how
  fast: `CPU`, `CPU — slow`, `CPU — very slow`, `GPU` or `Provider`, with rough tokens/s for chat on
  CPU and the reasoning in a tooltip. `hardwareExpectation(model, device)` in
  `packages/core/src/ai/hardware.ts` derives it from the server's device (shared servers are CPU), the
  model's weight size, format and quantisation, and a parameter count read from the name or estimated
  from the size. The only measured CPU chat figure is S7 (§14.1: 4B `Q4_K_M`, 2.5 GB, 20–33 tok/s on
  4 threads); generation on CPU is memory-bandwidth bound, so the rough figure is
  `50 / weight GB` tokens/s (the low end of S7), and buckets are ≥30 fast, ≥15 ok, ≥5 slow, else very
  slow. Non-chat models show their catalogue benchmark note when it has one. GPU and x86_64 speeds are
  not measured, so GPU shows no number. A model over ~7B parameters or 4.5 GB on a CPU server is
  *large for CPU*: the alias editor warns on that target and in a summary, and saving still succeeds
  with a warning toast (`{ success, warning }` from the action).
- **Playground streaming, compare and saved prompts (D464).** Chat streams token by token: the page
  posts to the dashboard endpoint `POST /ai/playground/stream`, which needs a session and `ai:invoke`
  on the org, mints a five-minute `aud: ai` workload JWT for the org (`sub: user:<id>`,
  `act: dashboard:ai-playground`, never sent to the browser) and forwards the gateway's SSE body
  (`stream: true`, `stream_options.include_usage`) untouched, so keys' limits, policies, usage and logs
  behave as for an app. The gateway URL is the public `https://ai.<content domain>/v1`;
  `YOAL_AI_GATEWAY_URL` overrides it (a dev gateway). Up to three columns run the same system and user
  prompt (plus temperature and max tokens) in parallel, each with its own model picker, a Stop button
  (aborting the browser request aborts the gateway request) and time to first token, total time,
  tokens in/out from the usage chunk, output tokens/s and cost. Cost reads "local" for Yoal-hosted
  routes and "—" for provider routes and aliases: Yoal stores no prices (§7.4.1). Thinking models'
  `reasoning_content` shows apart from the answer. Saved prompts (system, user, parameters and the
  compared models) live in the browser's `localStorage` per person and org; blocked or full storage
  just means none. Other tasks keep the request builder and code snippets.
- **REST**: `/api/v1/ai/{models,servers,aliases,policies,keys,usage,jobs}`; the inference API itself is on the
  gateway host, not `/api/v1`.
- **CLI**: `yoal ai models|servers|aliases|keys|usage`, `yoal ai run <model> [--image f|--pdf f|--prompt …]`,
  `yoal ai servers logs|sleep|wake`.
- **Docs**: `packages/docs/content/ai/` (overview, OpenAI SDK quick start in JS/Python/curl, tasks, reading,
  moderation and its limits, direct access, functions binding, limits and usage, licences).

---

## 13. Phases

Reordered on 2026-12-06 for a CPU-only fleet: everything Kieran can test comes first, and GPU serving is last.

| Phase | Builds | Exit |
|---|---|---|
| **N0** | CPU spikes S3, S4, S6, S7 (§14.1; S5 dropped with `zot` mirroring) | **Done 2026-12-06** on macOS arm64 + Docker Linux arm64 ([SPIKES.md](./SPIKES.md)); re-check throughput on Linux x86_64 when sizing prod limits |
| **N1** | Contracts, `0151_ai.sql` (models, servers, cache), catalogue file, engine seam with `tei`, `llama.cpp`, `whisper` and lean ONNX `yoal-tasks` (NSFW classifier, PP-OCRv5, Kokoro TTS); agent model cache (direct HF HTTPS fetch); `aiServers` desired state and helper unit (CPU, no egress); `aiServer` claims in `reservedByNode`; private direct access by attachment; dashboard Models/Servers; CLI | **Built 2026-12-06** (unit-tested across `contracts`, `db`, `core`, `agent`, `helper`, `control-plane`, `cli`; needs live Linux/Podman node soak once images are published) |
| **N2** | Gateway: pure-HTTP `apps/ai-gateway` as its own unit on `ingress` nodes only, `ai.<contentDomain>`, `yoal_ai_` keys (`aiModel` scope), project attachment env, workload identity audience `ai`, OpenAI routes (`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/audio/*`, `/v1/moderations`, plus `/v1/responses` pass-through-only) + `/v1/read`, translation for `tei`/`yoal-tasks`/`whisper`, `idle.mode: stop` (scale-to-zero with gateway wake-on-request and idle reaper), limits, usage ledger, quotas, Playground, Usage page; the shared mechanism (platform claim, per-org enablement, per-org concurrency share) and the default shared `yoal/nsfw` (AI29, `stop` by default) | **Built 2026-12-06** (end-to-end gateway, core, agent, helper, CLI and Svelte checks verified; needs live ingress-node soak with OpenAI JS/Python SDKs once deployed) |
| **N3** | Provider connections (AI30) with `openai-compatible` and `anthropic` adapters, aliases with fallback, function `ai` binding, assistant provider `yoal` | **Built 2026-12-06** (Anthropic streaming/tools/images translation, OpenAI-compatible pass-through, alias fallback, `env.AI` Function binding, assistant `yoal` provider, dashboard tabs & CLI verified) |
| **N4** | Reading and moderation products: separate `yoal-tasks-docling` image for Docling layout, `/v1/images/detect` and `/redact` (in `yoal-tasks`), moderation policies on keys (local or provider routes), async jobs, storage-event AI actions with quarantine/staging | **Built 2026-12-06** (`yoal-tasks` detect/redact + separate `yoal-tasks-docling` image, key/project/org moderation policies, async JSONL `/v1/jobs`, ETag-deduped storage-event upload rules with sidecar/quarantine/staging promotion, dashboard tabs & CLI verified) |
| **N5** | Other shared CPU models chosen by the operator, `full`-logging opt-in; public direct access with path allowlists; org models from HF/bucket/optional OCI; MCP tools; Open WebUI template | **Built 2026-12-06** (operator shared CPU servers, org-salted model cache, `<server-id>.ai.<domain>` public direct access + per-engine path allowlists + Caddy routes, opt-in `metadata`/`full` logging, 9 read/lifecycle AI MCP tools, and Open WebUI template verified) |
| **N6** | GPU, untested by the maintainer: needs CAPACITY A7 (or its model-server slice: `node_devices`, CDI hand-over, fail-closed) and the GPU spikes S1–S2 run by someone with the hardware; `vllm` on NVIDIA; GPU `sleep` idle mode; VRAM fit checks; GPU-hours; `cache_salt` for shared LLMs; VLM read prompts (rasterised via `yoal-tasks`); LoRA adapters | A vLLM server on a real GPU serves chat through the gateway; cold start and wake are measured and shown |
| **N7** | Scale: multi-copy load balancing on queue depth, session affinity, scale on queue depth (with SCALING), showback (CAPACITY A8) | A two-copy server keeps p95 latency under its target while load doubles |

N1–N4 are the whole product Kieran will run: moderation, reading, speech, embeddings, small local chat and
provider-backed chat behind one key.

---

## 14. Spikes

### 14.1 CPU spikes (N0 — completed 2026-12-06, see [SPIKES.md](./SPIKES.md))

| # | Question | Status / Outcome | Decides |
|---|---|---|---|
| S3 | `yoal-tasks` throughput, RAM and cold start (NSFW, PP-OCRv5, Kokoro) + `faster-whisper` int8 | **Passed** (`spikes/ai-cpu-bench/bench.py`): Falconsai `int8` 24.3 img/s / 301 MB / 0.34 s cold start; PP-OCRv5 1.80 pages/s / 976 MB; Kokoro 4.8× RT / 1.29 GB; Whisper turbo 3.78× RT / 2.22 GB; caught `faster-whisper` vs PyAV 15 bug | Default `yoal/nsfw` = Falconsai `int8`; `stop` cold-start timeouts; `whisper` audio decode path |
| S4 | Gateway overhead in Bun: added p50/p99 latency, `include_usage` rewriting, 500 concurrent streams | **Passed** (`spikes/ai-gateway-bench/bench.ts`): +0.02 ms p50, 500/500 streams 0 errors, ~199k tok/s ceiling, 7.6 MB idle / 55.7 MB @ 500 streams; caught `BUN_CONFIG_MAX_HTTP_REQUESTS=256` default | AI11, AI15, unit env `BUN_CONFIG_MAX_HTTP_REQUESTS=2048` |
| S5 | *Dropped (2026-12-06):* platform models fetch directly from Hugging Face HTTPS rather than mirroring through `zot`. Revisit only if multi-node HF bandwidth becomes a bottleneck. | — | — |
| S6 | Licence, format and commit check of the first catalogue | **Passed** (live HF/GitHub audit): NudeNet v3 confirmed AGPL-3.0; added `ctranslate2` format for Whisper; `bge-small-en-v1.5` added for CPU `safetensors`; all first-catalogue commits pinned | AI5 contents, AI29 model, `format` enum |
| S7 | Small chat on CPU: `Qwen3-4B-Q4_K_M` on `llama.cpp` server (`--read-only` + `:ro` weights) | **Passed** (`spikes/ai-chat-bench/bench.ts`): 9.1 s cold start, 4.25 GiB RAM (4096 ctx), 67–84 prompt tok/s, 20–33 gen tok/s, `include_usage` + `/metrics` verified | CPU chat catalogue (`minMemoryMb: 5120`), `llama.cpp` driver |

### 14.2 GPU spikes (before N6, need someone with a GPU)

Kieran has no GPU. These run on a contributor's machine or a briefly rented GPU VM; until they pass, the GPU
column of the catalogue and the `vllm`-on-NVIDIA path stay unshipped.

| # | Question | How | Decides |
|---|---|---|---|
| S1 | CDI with rootless Podman and `UserNS=auto` on an NVIDIA GPU (shared with CAPACITY S3) | `nvidia-ctk cdi generate`; vLLM container running `nvidia-smi` and one request | AI8 unit shape for GPUs; whether GPU servers need rootful Podman |
| S2 | vLLM under the AI8 unit: shared memory/IPC, no-network mode, cold start from a warm local cache for 8B and 30B models, sleep level 1 → wake time, host RAM needed; `cache_salt` and `priority` on the pinned version | Time each on the GPU | Idle defaults (AI10), `resources.memoryMb`, AI18 |

---

## 15. Proposals

| # | Proposal | Section |
|---|---|---|
| AI1 | AI is an org-owned set of resources (models, servers, aliases, policies, keys) with one gateway; no training, no image generation in this plan | §2 |
| AI2 | A fixed task list (`chat`, `embed`, `rerank`, `transcribe`, `speak`, `read`, `moderate`, `detect`) decides routes and translation | §4.1 |
| AI3 | Engines behind one `InferenceEngine` seam: `vllm`, `llama.cpp`, `tei`, `yoal-tasks`, `whisper`, `custom`; `yoal-tasks` is a first-party ONNX image | §4.2–4.3 |
| AI4 | A model is a pinned revision with per-file digests, a format allowlist (no pickles) and a licence record | §5.1 |
| AI5 | A versioned platform catalogue of permissively licensed models; enabling records licence acceptance; conditional licences need explicit operator conditions | §5.2 |
| AI6 | The agent fetches and verifies weights into a content-addressed node cache, mounted read-only; containers never download; org weights never shared across orgs | §5.4 |
| AI7 | A model server is a new resource with copies, device request, idle mode, limits and direct-access flags | §6.1 |
| AI8 | Model servers are a platform-rendered Quadlet unit: pinned image, read-only, `UserNS=auto`, no egress, admin routes host-only | §6.3 |
| AI9 | Dedicated servers (org-owned, direct access allowed) and shared models (platform-run, gateway only) | §6.4 |
| AI10 | Idle modes `always`, `stop` (N2, default for CPU and `yoal/nsfw`) and `sleep` (N6, vLLM GPU), with the gateway holding requests through cold start or wake | §6.5 |
| AI11 | The gateway is a separate pure-HTTP Bun process on `ingress` nodes only, configured from desired state, serving `ai.<contentDomain>/v1` and a private overlay endpoint; never decodes PDFs/images | §7.1 |
| AI12 | Gateway auth: IAM access keys restricted to `ai:invoke`, project attachment keys (OpenAI env optional), and workload identity with audience `ai` | §7.2 |
| AI13 | Route names `<org>/<server>[:adapter]`, `yoal/<model>`, aliases; least-outstanding routing with session affinity | §7.3 |
| AI14 | Aliases with ordered targets and fallback rules; external providers as targets later | §7.4 |
| AI15 | Per-key/project/org rate limits, concurrency and budgets, enforced in the gateway, reconciled from the ledger | §7.5 |
| AI16 | An hourly usage ledger (`ai_usage_hourly`) plus server hours, fed by the gateway; quotas via `registerCounter` | §7.5 |
| AI17 | Policies for moderation, logging (bodies off by default) and request size, inherited key → project → org | §7.6 |
| AI18 | Shared servers isolate tenants with per-org fair queueing and prefix-cache salting | §11.2 |
| AI19 | Direct access to dedicated servers: private by attachment, public on `ais-<id>.<contentDomain>` (D535) behind a step-up | §8.1 |
| AI20 | Per-engine native path allowlists; engine admin routes are agent-only | §8.2 |
| AI21 | `/v1/read` for images and PDFs with text, Markdown and boxed blocks, from OCR heads or VLMs | §9.1 |
| AI22 | `/v1/moderations` in OpenAI's shape, reporting only categories the model can judge; `/v1/images/detect` and `/redact` | §9.2 |
| AI23 | Async AI jobs over bucket objects with JSONL results | §9.4 |
| AI24 | Storage event rules can run an AI action (moderate/read/detect), write sidecars or tags, and quarantine | §9.4 |
| AI25 | MCP gets read tools and dedicated-server lifecycle; never keys, exposure, licences, placement or purges | §11.6 |
| AI26 | Permissions `ai:*`, `aiServer:*` (expose is step-up, never MCP), `aiModel:*`, `aiPolicy:update`, `platform:ai` | §11.7 |
| AI27 | Function binding `ai` and assistant provider `yoal` | §10 |
| AI28 | Engine options come from an allowlist; `trust_remote_code` only on reviewed platform models | §11.3 |
| AI29 | A CPU nudity classifier is a shared model (`yoal/nsfw`) enabled for every org on install with `idle.mode: stop` by default (zero idle RAM until used), with a per-org concurrency share; operators can turn it off per install or per org | §5.2 |
| AI30 | Provider connections (`openai-compatible`, `anthropic`) hold an org's own provider key and expose provider models as gateway routes, under the same keys, limits, policies and usage | §7.4.1 |

---

## 16. Alternatives considered

| Alternative | Why not |
|---|---|
| **LiteLLM proxy as the gateway** | Python, needs its own Postgres and Redis for virtual keys and budgets, and keeps a second key store beside IAM. Yoal would sync keys, limits and usage both ways. Its provider adapters are the attractive part; N3's provider connections need only OpenAI-compatible and Anthropic shapes. |
| **Envoy AI Gateway / Kong AI** | Envoy's needs Envoy Gateway and a global rate-limit service with Redis, designed around Kubernetes; Kong's token limits are enterprise-only. Both duplicate Caddy at the edge. |
| **llm-d / vLLM production-stack / KServe** | Kubernetes-native. Their best idea (KV-aware routing) is reduced here to session affinity plus queue depth, which is enough at Yoal's scale. |
| **Ollama as the CPU engine** | Its model manager and registry duplicate the catalogue and cache, its OpenAI layer is documented as experimental, and it downloads weights itself. `llama.cpp`'s server is what it wraps. |
| **Triton Inference Server for `yoal-tasks`** | Handles ONNX well but is a multi-GB image whose pre/post-processing (resize, NMS, PDF raster, OCR line grouping) still needs Python backends; `yoal-tasks` is that Python without the rest. |
| **The gateway inside the agent** | Long streams would die on every agent restart or update; the agent's memory would hold request bodies. The D241 proxy is small and connection-oriented; this is not. Kieran chose the separate process on 2026-12-06. |
| **A separate AI key type and table** | A second key store beside IAM (rotation, CIDRs, audit, step-up all duplicated). The `yoal_ai_` prefix on ordinary access keys gives the visible distinction without it. |
| **The gateway inside the control plane** | Puts every token through the HA-sensitive control plane and its standby cutover. |
| **Model servers as ordinary container apps** | Kept as the unmanaged path (§8.3), but cannot give fetched-and-pinned weights, no egress, sleep, the gateway or per-model usage. |
| **Containers download their own weights** | Needs egress from the model container, re-downloads per copy, and cannot verify digests before the engine loads them. |
| **NudeNet as the default nudity model** | Licence unclear (likely AGPL-3.0 via YOLOv8 training); Apache-2.0 classifiers cover the default yes/no case. Detection stays available to operators who accept it. |
| **Per-request GPU sharing in the first cut** | CAPACITY rejects fractional GPUs first; sleep-swapping models on one GPU waits for child devices. |

---

## 17. Risks and open questions

**Risks**

- The GPU path will not be exercised by the maintainer. It is designed so that it can be built later, but code for
  it written before S1–S2 run is untested code; N6 should not start until someone has the hardware. When it does,
  GPU work depends on CAPACITY A7, which depends on A1–A2; N6 can take a narrow slice (`node_devices` and CDI
  hand-over for `aiServer` only) if the ledger is not ready.
- CPU inference is slow for chat beyond ~8B parameters. The CPU catalogue says so per entry (S7's tokens/s), and
  the dashboard points larger needs at provider connections rather than letting an org place a 70B GGUF on a
  4-core VPS.
- The default shared `yoal/nsfw` runs on shared nodes that also hold the platform. Its claim, a per-org
  concurrency share and a global concurrency cap keep it from crowding out the control plane; S3 sizes them.
- Provider connections put third-party keys in the gateway's memory and send prompts off-platform. The keys are
  org secrets, egress is allowlisted to the connection's host, and the dashboard marks provider routes as leaving
  Yoal.
- Engine versions move fast and rename metrics and flags between releases. Each driver pins versions and has a
  contract test against the real image in CI (`tests/e2e/ai-engines.e2e.ts`, CPU images only in CI).
- Licences change between model revisions; the catalogue pins revisions for this reason, and an operator re-accepts
  when a catalogue update changes a licence.
- Moderation false negatives on a public platform carry reputational and legal weight; §9.3's wording must reach
  the dashboard, not only the docs.
- Large weights on small disks: the cache cap and placement scoring must keep the root disk safe (D291's lesson
  about writing to the wrong disk applies).

### 17.1 Settled with Kieran (2026-12-06)

| Question | Answer | Effect on the plan |
|---|---|---|
| GPUs in the fleet | None, and none planned; only CPU tasks will be tested | Phases reordered (§13); GPU last (N6) and gated on outside spikes (§14.2); CPU spike S7 added |
| Gateway separate or in the agent | Separate | AI11 stands; `yoal-ai-gateway` is its own unit |
| External providers (BYOK) | Yes | Provider connections (AI30) moved from N6 to N3 |
| Text-to-speech early | Yes | Kokoro head and `whisper` in N1; `/v1/audio/*` in N2 |
| Shared nudity model on by default | Yes | AI29; the shared mechanism moves into N2 with the gateway |
| Model server resource vs template (Q1) | Own platform-managed resource (`aiServer`) | AI7–AI8 stand; keeps agent-fetched weights and no-egress containers |
| CPU scale-to-zero (`idle.mode: stop`, Q2) | Move `stop` into N2; default for `yoal/nsfw` and CPU servers | AI10 & AI29 updated; fresh installs burn zero idle RAM for `yoal/nsfw`; GPU `sleep` stays in N6 |
| Gateway placement (Q3) | `ingress` nodes only | AI11 updated; keeps BYOK keys/egress off worker nodes and respects CAPACITY RA4 on dedicated pools |
| Platform model distribution (Q4) | Direct agent fetch from HF HTTPS (no `zot` mirroring) | AI6 updated; spike S5 dropped; `source.kind: oci` kept optional for org models in N5 |
| Media parsing & Docling split (Q5) | Pure-HTTP gateway; lean ONNX `yoal-tasks`; separate `yoal-tasks-docling` image | §4.3, §7.1, §9.1–9.2 updated; no untrusted PDF/image parsing in the secret-holding gateway |

### 17.2 Adopted defaults (settled unless revisited)

1. **Shared chat models** (Kieran: "don't know"). Allow as an operator choice in N5 with small models only (≤4B),
   and point orgs at provider connections for anything larger. Shared CPU chat is slow and needs the fairness
   work most.
2. **AI key type** (Kieran: "don't know"). Ordinary IAM access keys restricted to `ai:invoke`, issued with a
   `yoal_ai_` prefix (§7.2). Gives a visible difference without a second key store.
3. **Testing `vllm` without a GPU.** The `vllm` driver's contract test runs vLLM's CPU image in CI with a tiny
   model (S7 checks the nodes' instruction sets). vLLM is not offered as a CPU engine to users, because
   `llama.cpp` is faster there.
4. **`/v1/responses` scope.** `/v1/chat/completions` is the universal chat API across all local engines and
   provider adapters; `/v1/responses` is stateless pass-through only for upstreams that natively support it
   (OpenAI BYOK in N3, vLLM in N6), with no response-history state stored in Yoal.
