/**
 * N0 Spike S7: Small chat on CPU (`llama.cpp` server + Qwen3-4B Q4_K_M).
 *
 * Also validates key AI8 / AI11 / AI16 assumptions against the real engine:
 *   - Read-only container (`--read-only`) + read-only weights mount (`:ro`)
 *   - `/health` readiness + warm-cache cold-start latency
 *   - Streaming `/v1/chat/completions` with `stream_options.include_usage=true`
 *   - TTFT, prompt eval tok/s, generation tok/s, and container RSS
 */

import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CACHE_DIR = join(homedir(), '.cache', 'yoal-ai-bench', 'gguf');
mkdirSync(CACHE_DIR, { recursive: true });

const REPO = 'Qwen/Qwen3-4B-GGUF';
const REVISION = 'bc640142c66e1fdd12af0bd68f40445458f3869b';
const FILE = 'Qwen3-4B-Q4_K_M.gguf';
const MODEL_PATH = join(CACHE_DIR, FILE);
const IMAGE = 'ghcr.io/ggml-org/llama.cpp:server';
const THREADS = Number(process.env.BENCH_THREADS ?? '4');
const PORT = 18084;
const CONTAINER_NAME = 'yoal-s7-llama-bench';

async function ensureModel() {
  if (existsSync(MODEL_PATH) && statSync(MODEL_PATH).size > 2_000_000_000) {
    console.error(`Using cached ${MODEL_PATH}`);
    return;
  }
  const url = `https://huggingface.co/${REPO}/resolve/${REVISION}/${FILE}`;
  console.error(`Downloading ${url}...`);
  const dl = Bun.spawn(['curl', '-L', '--fail', '-o', `${MODEL_PATH}.part`, url], {
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const code = await dl.exited;
  if (code !== 0) throw new Error(`curl exited with ${code}`);
  await Bun.spawn(['mv', `${MODEL_PATH}.part`, MODEL_PATH]).exited;
}

async function execOut(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(p.stdout).text();
  const err = await new Response(p.stderr).text();
  const code = await p.exited;
  if (code !== 0) throw new Error(`${cmd.join(' ')} failed (${code}): ${err}`);
  return out.trim();
}

async function main() {
  await ensureModel();

  console.error(`Pulling ${IMAGE} if needed...`);
  await execOut(['docker', 'pull', IMAGE]);

  // Clean up any leftover container
  await Bun.spawn(['docker', 'rm', '-f', CONTAINER_NAME], { stdout: 'ignore', stderr: 'ignore' }).exited;

  const tStart = performance.now();
  await execOut([
    'docker',
    'run',
    '-d',
    '--rm',
    '--name',
    CONTAINER_NAME,
    '--read-only',
    '--tmpfs',
    '/tmp:size=64m',
    '-v',
    `${CACHE_DIR}:/models:ro`,
    '-p',
    `127.0.0.1:${PORT}:8080`,
    IMAGE,
    '--model',
    `/models/${FILE}`,
    '--threads',
    String(THREADS),
    '--ctx-size',
    '4096',
    '--host',
    '0.0.0.0',
    '--port',
    '8080',
    '--metrics',
  ]);

  try {
    // Poll /health until ready
    let ready = false;
    while (performance.now() - tStart < 120_000) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/health`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {}
      await Bun.sleep(100);
    }
    if (!ready) throw new Error('llama-server failed to become ready in 120s');
    const coldStartMs = Number((performance.now() - tStart).toFixed(0));

    // Check /metrics availability
    const metricsRes = await fetch(`http://127.0.0.1:${PORT}/metrics`);
    const metricsText = metricsRes.ok ? await metricsRes.text() : '';
    const metricNames = metricsText
      .split('\n')
      .filter((l) => l.startsWith('# TYPE '))
      .map((l) => l.split(' ')[2]);

    const prompts = [
      {
        name: 'short',
        messages: [{ role: 'user', content: '/no_think Give three bullet points explaining why read-only container root filesystems improve security.' }],
        max_tokens: 96,
      },
      {
        name: 'medium',
        messages: [
          {
            role: 'system',
            content: 'You are a concise infrastructure engineer. Answer directly without preamble.',
          },
          {
            role: 'user',
            content:
              '/no_think Compare running PostgreSQL synchronous replication versus asynchronous replication with WAL archiving to object storage across two regions. Cover RPO, RTO, write latency, and failure modes.',
          },
        ],
        max_tokens: 160,
      },
      {
        name: 'json-extract',
        messages: [
          {
            role: 'user',
            content:
              '/no_think Extract JSON with fields {vendor, invoice_id, total_gbp} from: "Invoice #2026-1206 from Yoal Cloud Ltd for Acme Cloud Ltd. Subtotal 648.50 GBP, VAT 129.70 GBP, Total Due 778.20 GBP." Return JSON only.',
          },
        ],
        max_tokens: 80,
      },
    ];

    // Warmup
    await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen3-4b',
        messages: [{ role: 'user', content: '/no_think Say hi.' }],
        max_tokens: 8,
        stream: false,
      }),
    }).then((r) => r.text());

    const runs = [];
    for (const p of prompts) {
      const t0 = performance.now();
      const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen3-4b',
          messages: p.messages,
          max_tokens: p.max_tokens,
          temperature: 0.2,
          stream: true,
          stream_options: { include_usage: true },
        }),
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let ttftMs = 0;
      let content = '';
      let usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;
      let timings: Record<string, number> | null = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 2);
          if (!block.startsWith('data: ')) continue;
          const payload = block.slice(6).trim();
          if (payload === '[DONE]') continue;
          const parsed = JSON.parse(payload);
          const delta = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.delta?.reasoning_content;
          if (delta && !ttftMs) ttftMs = performance.now() - t0;
          if (delta) content += delta;
          if (parsed.usage) usage = parsed.usage;
          if (parsed.timings) timings = parsed.timings;
        }
      }
      const totalMs = performance.now() - t0;
      const compToks = usage?.completion_tokens ?? 0;
      const genMs = Math.max(1, totalMs - ttftMs);
      runs.push({
        name: p.name,
        ttftMs: Number(ttftMs.toFixed(1)),
        totalMs: Number(totalMs.toFixed(1)),
        promptTokens: usage?.prompt_tokens ?? null,
        completionTokens: compToks,
        genTokPerSec: timings?.predicted_per_second
          ? Number(timings.predicted_per_second.toFixed(2))
          : Number(((compToks / genMs) * 1000).toFixed(2)),
        promptTokPerSec: timings?.prompt_per_second
          ? Number(timings.prompt_per_second.toFixed(2))
          : null,
        includeUsageWorked: usage !== null,
        sampleOutput: content.trim().slice(0, 140),
      });
    }

    const dockerStats = await execOut([
      'docker',
      'stats',
      '--no-stream',
      '--format',
      '{{.MemUsage}}',
      CONTAINER_NAME,
    ]);

    console.log(
      JSON.stringify(
        {
          image: IMAGE,
          model: `${REPO}/${FILE}`,
          revision: REVISION,
          threads: THREADS,
          readOnlyRootAndModelMount: true,
          coldStartMs,
          containerMemUsage: dockerStats,
          metricCount: metricNames.length,
          sampleMetrics: metricNames.slice(0, 12),
          runs,
        },
        null,
        2,
      ),
    );
  } finally {
    await Bun.spawn(['docker', 'rm', '-f', CONTAINER_NAME], { stdout: 'ignore', stderr: 'ignore' }).exited;
  }
}

await main();
