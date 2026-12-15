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
- Input moderation policies (`block` or `flag`) still run on cache hits.
- Rate limits (RPM, concurrency) and daily/monthly budgets are still enforced. A cache hit settles zero upstream tokens against TPM and token budgets.
- Usage records count the request and increment `cache_hits` with zero input/output tokens. **AI → Usage** displays the overall cache hit rate and per-model cached share, and `GET /api/v1/ai/usage?format=csv` includes a `cache_hits` column.

### Gateway storage tuning

By default, each ingress gateway keeps cached responses in a bounded in-memory LRU store (64 MiB total cap, 2 MiB per entry, 10,000 entries). Operators can tune or persist the store on ingress nodes with environment variables on `yoal-ai-gateway`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `YOAL_AI_GATEWAY_CACHE_MAX_BYTES` | `67108864` (64 MiB) | Maximum in-memory cache size in bytes. |
| `YOAL_AI_GATEWAY_CACHE_PATH` | unset | Optional SQLite file path for a bounded persistent backing store on the ingress host. |
