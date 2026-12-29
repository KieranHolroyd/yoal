---
title: AI gateway and models
description: Run local CPU models, connect external AI providers, route through aliases with optional exact-match response caching, and track usage.
---

Yoal AI gives your applications one OpenAI-compatible gateway (`https://ai.<contentDomain>/v1`) for local CPU model servers, shared platform models and external provider connections. You manage scoped `yoal_ai_` keys, rate limits, budgets, moderation policies, routing aliases and hourly usage from **AI** in the dashboard or the `yoal ai` CLI.

## Connecting an app

Attach the gateway to a project to mint a project-scoped AI key and inject `YOAL_AI_URL` and `YOAL_AI_KEY` (and optionally `OPENAI_BASE_URL` and `OPENAI_API_KEY`) on the next activation:

```sh
yoal ai gateway attach my-app
```

You can also create standalone keys under **AI → Keys** or with `yoal ai keys create`, restricted to specific model patterns (`*`, `yoal/*`, `<org>/<server>`, or an alias name), RPM/TPM limits, concurrency caps and daily or monthly token budgets.

```sh
curl -X POST https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer yoal_ai_..." \
  -H "Content-Type: application/json" \
  -d '{
    "model": "chat",
    "temperature": 0,
    "messages": [{ "role": "user", "content": "Summarise this in one sentence." }]
  }'
```

## Running a model yourself

An admin enables a model once under **AI → Models**, which also records that you accept its licence. Then create a server for it under **AI → Servers**, or from the CLI:

```sh
yoal ai models enable qwen3-4b
yoal ai servers create chat-4b --model qwen3-4b
```

The first start downloads the model and its engine, from a few seconds to several minutes. The server's page says what it is doing, and why if it does not start. Call it through the gateway as `<org>/<server>` or just `<server>`.

| Model | What it does | Endpoint | Memory |
| --- | --- | --- | --- |
| `qwen3-4b`, `qwen3-8b` | Chat | `/v1/chat/completions` | 5 GB, 9 GB |
| `bge-small-en` | English embeddings | `/v1/embeddings` | 0.5 GB |
| `qwen3-embed-0.6b` | Multilingual embeddings | `/v1/embeddings` | 1.5 GB |
| `bge-reranker-v2-m3` | Orders documents by relevance | `/v1/rerank` | 1.5 GB |
| `whisper-turbo` | Speech to text | `/v1/audio/transcriptions` | 2.5 GB |
| `kokoro-82m` | Text to speech | `/v1/audio/speech` | 1.5 GB |
| `pp-ocrv5` | Reads text in images and PDFs | `/v1/read` | 1 GB |
| `nsfw` | Image moderation, ready on every install as `yoal/nsfw` | `/v1/moderations` | 0.5 GB |

These run on the processor, so expect them to be slower than a hosted service. On an older 6-core server the 4B chat model writes about 9 words a second and reads about 20, and a short recording takes about 12 seconds to transcribe. Stream chat answers, and keep prompts short.

- **Speech** accepts OpenAI's voice names (`alloy`, `nova`, …) and Kokoro's own, and `response_format` `wav` (the default), `mp3`, `opus`, `flac` or `pcm`.
- **Transcription** accepts `response_format` `json`, `verbose_json`, `text`, `srt` or `vtt`. Passing `language` avoids a wrong guess on very short clips.
- **Sleeping servers**: with idle mode `stop`, a server frees its memory after a quiet period and the next request wakes it. That request waits, normally for a few seconds and at most 90 before it gets `503 model_starting`.

### From a function

Attach the gateway to the project and the function gets `env.AI`:

```sh
yoal ai gateway attach my-function
```

```js
const answer = await env.AI.run('chat-4b', { messages: [{ role: 'user', content: 'Hello' }] });
const vectors = await env.AI.run('bge-small-en', { text: ['first', 'second'] });
```

To give it another name, add `"ai": { "binding": "MODELS" }` to `wrangler.jsonc`.

### A server's own address

Turn on **Public URL** on a server's page (or run `yoal ai servers expose <server>`) to reach the engine's native API at `https://ais-<id>.<your content domain>`. It needs an AI key that may use that server.

## Many files at once

A batch job runs a list of files through one model. Files come from your storage or from HTTPS URLs:

```sh
yoal ai jobs create --task read --model pp-ocrv5 \
  --object yoal://media/invoices/march.pdf --url https://example.com/april.pdf
yoal ai jobs list
yoal ai jobs results aij_0123456789abcdef
```

The tasks are `read`, `moderate`, `detect` and `transcribe`. Results are JSON lines, one per file, in the order you gave them. A file that fails has its own error line and does not stop the rest. Add `--output-prefix yoal://media/results/` to also save them to a bucket. Finished jobs are kept for 30 days.

To check every new upload to a bucket instead, add an upload rule under **AI → Automation**. A rule can tag each file, write its result next to it as `<file>.yoal-ai.json`, and move flagged files to one folder or clean ones to another.

## Aliases and fallbacks

An **alias** gives your apps a stable model name backed by an ordered list of targets (dedicated model servers, shared platform models, or BYOK provider routes). When a target is unavailable, overloaded, timed out or rate-limited, the gateway tries the next target in order.

Create or edit aliases in **AI → Aliases**, or from the CLI:

```sh
yoal ai aliases set chat --target my-org/chat-4b --target my-org/openai/gpt-4o-mini
yoal ai aliases list
```

## Exact-match response cache

Each alias includes an opt-in **exact-match response cache** (off by default). Turning it on serves identical, deterministic requests directly from the gateway with zero upstream token cost.

### Enabling the cache

In the dashboard, open **AI → Aliases**, create or edit an alias, tick **Cache identical deterministic, non-streaming requests for this organisation**, and set a **Cache TTL** in seconds (default `300`, range `1` to `604800`).

From the CLI:

```sh
yoal ai aliases set chat \
  --target my-org/chat-4b \
  --cache \
  --cache-ttl 600
```

Via the REST API, pass `cache` when creating (`POST /api/v1/ai/aliases`) or updating (`PATCH /api/v1/ai/aliases/:id`) an alias:

```json
{
  "cache": {
    "enabled": true,
    "ttlSeconds": 600
  }
}
```

### What is cached

The gateway caches a response only when all of the following hold:

- The request targets an alias with caching enabled.
- The route is `/v1/chat/completions`, `/v1/completions`, `/v1/responses`, `/v1/embeddings` or `/v1/rerank`.
- The request is non-streaming (`stream` is not `true`).
- For text generation routes, no `tools` or `functions` are declared (and responses containing tool calls are never stored).
- For text generation routes, either `temperature` is `0`, or an integer `seed` is set and the upstream target honours `seed` (`openai-compatible` providers and local OpenAI-compatible engines such as `llama.cpp` and `vllm`). Anthropic provider targets do not support `seed`, so only `temperature: 0` is cached on Anthropic targets. Embeddings and rerank are always deterministic.

### Cache keys and isolation

Entries are keyed by a SHA-256 hash of the organisation id, alias id and route name, ordered target list, endpoint path and normalised request parameters (canonical key order, single-part text content arrays normalised to strings, `stop` normalised to an array, `n: 1` canonicalised, and non-semantic fields such as `model`, `stream`, `stream_options` and `user` excluded).

- Cache entries are **never shared across organisations**.
- Changing an alias's targets, TTL or cache toggle invalidates its cached entries on gateway reload.
- Every cache-eligible request returns an `x-yoal-cache` response header set to `hit` or `miss`.

### Policy, limits and usage

A cache hit skips the upstream model server or external provider, but still runs the caller's full authorisation path:

- Authentication, key model allowlists and request size limits are checked before cache lookup.
- Input moderation policies (`block` or `flag`) still run on cache hits. With `block`, a request the moderation model could not check is refused with `moderation_unavailable`; with `flag` it goes through.
- Rate limits (RPM, concurrency) and daily/monthly budgets are still enforced. A cache hit settles zero upstream tokens against TPM and token budgets.
- Usage records count the request and increment `cache_hits` with zero input/output tokens. **AI → Usage** displays the overall cache hit rate and per-model cached share, and `GET /api/v1/ai/usage?format=csv` includes a `cache_hits` column.

### Gateway storage tuning

By default, each ingress gateway keeps cached responses in a bounded in-memory LRU store (64 MiB total cap, 2 MiB per entry, 10,000 entries). Operators can tune or persist the store on ingress nodes with environment variables on `yoal-ai-gateway`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `YOAL_AI_GATEWAY_CACHE_MAX_BYTES` | `67108864` (64 MiB) | Maximum in-memory cache size in bytes. |
| `YOAL_AI_GATEWAY_CACHE_PATH` | unset | Optional SQLite file path for a bounded persistent backing store on the ingress host. |
