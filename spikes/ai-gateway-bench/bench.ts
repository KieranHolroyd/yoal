/**
 * N0 Spike S4: Bun AI gateway streaming proxy benchmark (multi-process).
 *
 * Spawns three isolated processes so Bun's per-process fetch pool and RSS
 * measurements reflect production accurately:
 *   - upstream: fake OpenAI SSE server
 *   - gateway:  prototype yoal-ai-gateway (SHA-256 key lookup, concurrency
 *               limit, stream_options.include_usage injection/stripping,
 *               usage ledger, Unix socket or TCP)
 *   - driver:   load generator (this parent process)
 *
 * Runs with BUN_CONFIG_MAX_HTTP_REQUESTS=2048 (Bun defaults to 256, which
 * caps outbound concurrent streams in a proxy unless raised!).
 */

import { createHash } from 'node:crypto';
import { unlinkSync } from 'node:fs';

const role = process.argv.find((a) => a.startsWith('--role='))?.slice(7) ?? 'driver';

// ---------------------------------------------------------------------------
// Upstream role
// ---------------------------------------------------------------------------
if (role === 'upstream') {
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== '/v1/chat/completions') {
        return new Response('not found', { status: 404 });
      }
      const body = (await req.json()) as {
        model?: string;
        stream_options?: { include_usage?: boolean };
        _chunks?: number;
        _delayMs?: number;
      };
      const chunks = body._chunks ?? 40;
      const delayMs = body._delayMs ?? 10;
      const includeUsage = body.stream_options?.include_usage === true;

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < chunks; i++) {
            const payload = JSON.stringify({
              id: 'chatcmpl-bench',
              object: 'chat.completion.chunk',
              created: 1765000000,
              model: body.model ?? 'test-model',
              choices: [
                {
                  index: 0,
                  delta: { content: `tok${i} ` },
                  finish_reason: i === chunks - 1 ? 'stop' : null,
                },
              ],
            });
            controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
            if (delayMs > 0) await Bun.sleep(delayMs);
          }
          if (includeUsage) {
            const usageChunk = JSON.stringify({
              id: 'chatcmpl-bench',
              object: 'chat.completion.chunk',
              created: 1765000000,
              model: body.model ?? 'test-model',
              choices: [],
              usage: {
                prompt_tokens: 128,
                completion_tokens: chunks,
                total_tokens: 128 + chunks,
              },
            });
            controller.enqueue(encoder.encode(`data: ${usageChunk}\n\n`));
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });

      return new Response(stream, {
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        },
      });
    },
  });
  console.log(`READY http://127.0.0.1:${server.port}`);
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------
// Gateway role
// ---------------------------------------------------------------------------
if (role === 'gateway') {
  const upstreamUrl = process.env.UPSTREAM_URL!;
  const rawKey = process.env.API_KEY!;
  const socketPath = process.env.UNIX_SOCKET;
  if (socketPath) {
    try {
      unlinkSync(socketPath);
    } catch {}
  }

  const keyHash = createHash('sha256').update(rawKey).digest('hex');
  const keys = new Map<string, { maxConcurrency: number; inFlight: number }>([
    [keyHash, { maxConcurrency: 2000, inFlight: 0 }],
  ]);
  const usageLedger = { requests: 0, promptTokens: 0, completionTokens: 0 };
  const encoder = new TextEncoder();

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === '/_stats') {
      return Response.json({
        rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
        usageLedger,
      });
    }
    if (url.pathname === '/_reset') {
      usageLedger.requests = 0;
      usageLedger.promptTokens = 0;
      usageLedger.completionTokens = 0;
      return Response.json({ ok: true });
    }

    const auth = req.headers.get('authorization');
    if (!auth?.startsWith('Bearer ')) {
      return Response.json({ error: { code: 'unauthorized' } }, { status: 401 });
    }
    const digest = createHash('sha256').update(auth.slice(7)).digest('hex');
    const keyEntry = keys.get(digest);
    if (!keyEntry) {
      return Response.json({ error: { code: 'invalid_key' } }, { status: 401 });
    }
    if (keyEntry.inFlight >= keyEntry.maxConcurrency) {
      return Response.json({ error: { code: 'rate_limited' } }, { status: 429 });
    }

    keyEntry.inFlight++;
    const body = (await req.json()) as Record<string, unknown>;
    const isStream = body.stream === true;
    const clientAskedUsage =
      typeof body.stream_options === 'object' &&
      body.stream_options !== null &&
      (body.stream_options as Record<string, unknown>).include_usage === true;

    if (isStream && !clientAskedUsage) {
      body.stream_options = {
        ...(typeof body.stream_options === 'object' && body.stream_options !== null
          ? (body.stream_options as Record<string, unknown>)
          : {}),
        include_usage: true,
      };
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetch(`${upstreamUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      keyEntry.inFlight--;
      return Response.json({ error: { code: 'model_unavailable' } }, { status: 502 });
    }

    if (!isStream || !upstreamRes.body) {
      keyEntry.inFlight--;
      return upstreamRes;
    }

    const upstreamReader = upstreamRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let counted = false;

    const outStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (true) {
          const { value, done } = await upstreamReader.read();
          if (done) {
            if (buffer.length > 0) {
              controller.enqueue(encoder.encode(buffer));
              buffer = '';
            }
            if (!counted) {
              usageLedger.requests++;
              counted = true;
            }
            keyEntry.inFlight--;
            controller.close();
            return;
          }

          buffer += decoder.decode(value, { stream: true });
          let sepIdx: number;
          let emitted = false;

          while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
            const eventBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);

            if (eventBlock.startsWith('data: ')) {
              const dataStr = eventBlock.slice(6).trim();
              if (dataStr !== '[DONE]' && dataStr.includes('"usage"')) {
                try {
                  const parsed = JSON.parse(dataStr) as {
                    choices?: unknown[];
                    usage?: { prompt_tokens?: number; completion_tokens?: number };
                  };
                  if (parsed.usage) {
                    usageLedger.requests++;
                    usageLedger.promptTokens += parsed.usage.prompt_tokens ?? 0;
                    usageLedger.completionTokens += parsed.usage.completion_tokens ?? 0;
                    counted = true;
                    if (!clientAskedUsage && (!parsed.choices || parsed.choices.length === 0)) {
                      continue;
                    }
                  }
                } catch {}
              }
            }

            controller.enqueue(encoder.encode(`${eventBlock}\n\n`));
            emitted = true;
          }
          if (emitted) return;
        }
      },
      cancel() {
        upstreamReader.cancel().catch(() => {});
        keyEntry.inFlight--;
      },
    });

    return new Response(outStream, {
      status: upstreamRes.status,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-yoal-request-id': 'req_bench',
      },
    });
  };

  if (socketPath) {
    Bun.serve({ unix: socketPath, idleTimeout: 60, fetch: handler });
    console.log(`READY unix://${socketPath}`);
  } else {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 60, fetch: handler });
    console.log(`READY http://127.0.0.1:${server.port}`);
  }
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------
// Driver role (orchestrator)
// ---------------------------------------------------------------------------
function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx]!.toFixed(2));
}

async function spawnReady(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn(['bun', 'run', import.meta.path, ...args], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`Process exited early: ${args.join(' ')}`);
    buf += dec.decode(value, { stream: true });
    const nl = buf.indexOf('\n');
    if (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      if (line.startsWith('READY ')) {
        return { proc, url: line.slice(6) };
      }
    }
  }
}

async function runLoad(opts: {
  label: string;
  url: string;
  apiKey?: string;
  concurrency: number;
  chunksPerStream: number;
  chunkDelayMs: number;
}) {
  const ttfts: number[] = [];
  const totals: number[] = [];
  let errors = 0;
  let tokensTotal = 0;
  let leakedUsageChunks = 0;

  const t0 = performance.now();
  const tasks = Array.from({ length: opts.concurrency }, async () => {
    const reqStart = performance.now();
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

      const res = await fetch(`${opts.url}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'yoal/bench',
          stream: true,
          messages: [{ role: 'user', content: 'benchmark' }],
          _chunks: opts.chunksPerStream,
          _delayMs: opts.chunkDelayMs,
        }),
      });
      if (!res.ok || !res.body) {
        errors++;
        return;
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let gotFirst = false;
      let buf = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!gotFirst && value && value.byteLength > 0) {
          ttfts.push(performance.now() - reqStart);
          gotFirst = true;
        }
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.startsWith('data: ') && !block.includes('[DONE]')) {
            if (block.includes('"usage"')) leakedUsageChunks++;
            else tokensTotal++;
          }
        }
      }
      totals.push(performance.now() - reqStart);
    } catch {
      errors++;
    }
  });

  await Promise.all(tasks);
  const wallMs = performance.now() - t0;

  ttfts.sort((a, b) => a - b);
  totals.sort((a, b) => a - b);

  return {
    label: opts.label,
    concurrency: opts.concurrency,
    chunksPerStream: opts.chunksPerStream,
    chunkDelayMs: opts.chunkDelayMs,
    completed: totals.length,
    errors,
    wallMs: Number(wallMs.toFixed(1)),
    tokensTotal,
    tokensPerSec: Number(((tokensTotal / wallMs) * 1000).toFixed(0)),
    ttftP50: pct(ttfts, 50),
    ttftP95: pct(ttfts, 95),
    ttftP99: pct(ttfts, 99),
    totalP50: pct(totals, 50),
    totalP95: pct(totals, 95),
    totalP99: pct(totals, 99),
    leakedUsageChunks,
  };
}

const rawKey = 'yoal_ai_bench_secret_token_0123456789abcdef';
const up = await spawnReady(['--role=upstream'], {});
const gwDefault = await spawnReady(['--role=gateway'], {
  UPSTREAM_URL: up.url,
  API_KEY: rawKey,
});
const gwTuned = await spawnReady(['--role=gateway'], {
  UPSTREAM_URL: up.url,
  API_KEY: rawKey,
  BUN_CONFIG_MAX_HTTP_REQUESTS: '2048',
});

try {
  const idleStats = await fetch(`${gwTuned.url}/_stats`).then((r) => r.json());

  // Warmup
  await runLoad({
    label: 'warmup',
    url: gwTuned.url,
    apiKey: rawKey,
    concurrency: 50,
    chunksPerStream: 10,
    chunkDelayMs: 1,
  });
  await fetch(`${gwTuned.url}/_reset`);
  await fetch(`${gwDefault.url}/_reset`);

  // 1. Direct vs Gateway (default 256 pool vs tuned 2048 pool) at 500 concurrent streams
  const direct500 = await runLoad({
    label: 'direct-500x40@10ms',
    url: up.url,
    concurrency: 500,
    chunksPerStream: 40,
    chunkDelayMs: 10,
  });

  const gw500Default = await runLoad({
    label: 'gateway-default256-500x40@10ms',
    url: gwDefault.url,
    apiKey: rawKey,
    concurrency: 500,
    chunksPerStream: 40,
    chunkDelayMs: 10,
  });

  const gw500Tuned = await runLoad({
    label: 'gateway-tuned2048-500x40@10ms',
    url: gwTuned.url,
    apiKey: rawKey,
    concurrency: 500,
    chunksPerStream: 40,
    chunkDelayMs: 10,
  });
  const after500Stats = await fetch(`${gwTuned.url}/_stats`).then((r) => r.json());

  // 2. Peak ceiling throughput (100 concurrent x 100 chunks @ 0ms)
  await fetch(`${gwTuned.url}/_reset`);
  const directBurst = await runLoad({
    label: 'direct-100x100@0ms',
    url: up.url,
    concurrency: 100,
    chunksPerStream: 100,
    chunkDelayMs: 0,
  });
  const gwBurst = await runLoad({
    label: 'gateway-tuned2048-100x100@0ms',
    url: gwTuned.url,
    apiKey: rawKey,
    concurrency: 100,
    chunksPerStream: 100,
    chunkDelayMs: 0,
  });
  const afterBurstStats = await fetch(`${gwTuned.url}/_stats`).then((r) => r.json());

  console.log(
    JSON.stringify(
      {
        gatewayIdleRssMb: idleStats.rssMb,
        direct500,
        gw500Default,
        gw500Tuned,
        gw500Stats: after500Stats,
        directBurst,
        gwBurst,
        gwBurstStats: afterBurstStats,
      },
      null,
      2,
    ),
  );
} finally {
  up.proc.kill();
  gwDefault.proc.kill();
  gwTuned.proc.kill();
}
