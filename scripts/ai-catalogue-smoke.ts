/**
 * Boot every first-party (`yoal-tasks`) AI catalogue model in its engine image, the way a node
 * runs it, and wait for `/healthz`. A catalogue entry whose weights the engine cannot load (the
 * int8 NSFW export onnxruntime's CPU provider has no ConvInteger kernel for) otherwise only shows
 * up as a crash-looping server on a customer node.
 *
 * Same inputs as production: the files the agent downloads (HF `resolve/<revision>` or the file's
 * url, sha256-checked), `yoal-task.json` from the entry's task manifest, the image and env the
 * engine driver renders, and the helper's sandbox (read-only root, no capabilities, read-only
 * weights owned by another uid, 256 MiB /tmp).
 *
 *   bun scripts/ai-catalogue-smoke.ts [catalogue-id ...]
 *
 * YOAL_CONTAINER_CLI picks the CLI (default docker). YOAL_TASKS_IMAGE overrides the image, for a
 * locally built one.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { aiCatalogue, type AiCatalogueEntry } from '../packages/contracts/src/ai-catalogue.ts';
import { getEngineDriver } from '../packages/core/src/ai/engines.ts';

const CLI = process.env.YOAL_CONTAINER_CLI ?? 'docker';
const FIRST_PARTY = new Set(['yoal-tasks']);
const READY_TIMEOUT_MS = 180_000;

/**
 * One real request per task head, run inside the container (the image has Python and Pillow), so
 * a model that loads but cannot infer fails too. Prints a one-line summary.
 */
const PROBE = `
import io, json, sys, urllib.request
from PIL import Image, ImageDraw, ImageFont

def post(path, data, ctype):
    req = urllib.request.Request("http://127.0.0.1:8000" + path, data=data, headers={"Content-Type": ctype})
    return urllib.request.urlopen(req, timeout=120).read()

def png(img):
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()

head = sys.argv[1]
if head == "classify-image":
    res = json.loads(post("/tasks/classify-image", png(Image.new("RGB", (224, 224), (120, 160, 200))), "image/png"))
    assert "flagged" in res, res
    print("classify", res.get("flagged"))
elif head == "ocr":
    img = Image.new("RGB", (900, 200), "white")
    ImageDraw.Draw(img).text((30, 50), "YOAL OCR 2026", fill="black", font=ImageFont.load_default(size=80))
    res = json.loads(post("/tasks/ocr", png(img), "image/png"))
    text = " ".join(page.get("text", "") for page in res["pages"])
    assert "OCR" in text.upper(), res
    print("ocr", repr(text))
elif head == "speak":
    wav = post("/tasks/speak", json.dumps({"input": "Yoal smoke test."}).encode(), "application/json")
    assert wav[:4] == b"RIFF" and len(wav) > 10000, len(wav)
    print("speak", len(wav), "bytes")
else:
    print("no probe for", head)
`;

function run(args: string[], allowFailure = false): string {
	const result = Bun.spawnSync([CLI, ...args], { stdout: 'pipe', stderr: 'pipe' });
	if (result.exitCode !== 0 && !allowFailure)
		throw new Error(`${CLI} ${args[0]} failed (${result.exitCode}): ${result.stderr.toString().trim()}`);
	return result.stdout.toString() + result.stderr.toString();
}

async function download(entry: AiCatalogueEntry, dir: string): Promise<void> {
	const source = entry.source;
	if (source.kind !== 'hf' && source.kind !== 'url') throw new Error(`source kind ${source.kind} is not downloadable`);
	for (const file of source.files) {
		const url =
			file.url ?? (source.kind === 'hf' ? `https://huggingface.co/${source.repo}/resolve/${source.revision}/${file.path}` : '');
		if (!url) throw new Error(`no download URL for ${file.path}`);
		const res = await fetch(url, { redirect: 'follow' });
		if (!res.ok) throw new Error(`download ${url}: HTTP ${res.status}`);
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (file.sha256) {
			const actual = createHash('sha256').update(bytes).digest('hex');
			if (actual !== file.sha256.toLowerCase()) throw new Error(`sha256 mismatch for ${file.path}: ${actual}`);
		}
		const dest = join(dir, file.path);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, bytes);
	}
	if (entry.taskManifest) writeFileSync(join(dir, 'yoal-task.json'), JSON.stringify(entry.taskManifest, null, 2));
	// The agent's cache modes: the container runs as an unrelated uid.
	for (const path of new Bun.Glob('**/*').scanSync({ cwd: dir, onlyFiles: false })) {
		const full = join(dir, path);
		chmodSync(full, statSync(full).isDirectory() ? 0o755 : 0o644);
	}
	chmodSync(dir, 0o755);
}

async function smoke(entry: AiCatalogueEntry, port: number): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), 'yoal-ai-smoke-'));
	const dir = join(root, entry.name);
	mkdirSync(dir);
	const name = `yoal-ai-smoke-${entry.name}`;
	try {
		await download(entry, dir);
		const rendered = getEngineDriver(entry.engine).render({
			modelName: entry.name,
			modelDir: `/models/${entry.name}`,
			engineVersion: entry.engineVersion,
			device: 'cpu',
			cpus: 2,
			memoryMb: Math.max(entry.profile.recommendedMemoryMb, 512),
			maxConcurrency: 1,
			options: entry.options,
		});
		const image = process.env.YOAL_TASKS_IMAGE ?? rendered.image;
		run(['rm', '-f', name], true);
		run([
			'run', '-d', '--name', name,
			'--read-only', '--cap-drop=all', '--security-opt=no-new-privileges',
			'--tmpfs', '/tmp:rw,size=256m', `--shm-size=${rendered.shmSizeMb ?? 64}m`,
			'-p', `127.0.0.1:${port}:${rendered.containerPort}`,
			'-e', 'HF_HUB_OFFLINE=1', '-e', 'TRANSFORMERS_OFFLINE=1',
			...Object.entries(rendered.env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
			'-v', `${dir}:/models/${entry.name}:ro`,
			image,
		]);
		const deadline = Date.now() + READY_TIMEOUT_MS;
		while (Date.now() < deadline) {
			const state = run(['inspect', '-f', '{{.State.Running}}', name], true).trim();
			if (state !== 'true') throw new Error(`container exited before ready:\n${run(['logs', name], true).slice(-4000)}`);
			const ok = await fetch(`http://127.0.0.1:${port}${rendered.readinessPath}`)
				.then((res) => res.ok)
				.catch(() => false);
			if (ok) {
				const head = String(entry.taskManifest?.head ?? '');
				const probe = Bun.spawnSync([CLI, 'exec', name, 'python', '-c', PROBE, head], { stdout: 'pipe', stderr: 'pipe' });
				if (probe.exitCode !== 0)
					throw new Error(`ready, but a ${head} request failed:\n${probe.stderr.toString().slice(-3000)}\n${run(['logs', name], true).slice(-2000)}`);
				console.log(`     ${probe.stdout.toString().trim()}`);
				return;
			}
			await Bun.sleep(1000);
		}
		throw new Error(`not ready after ${READY_TIMEOUT_MS / 1000}s:\n${run(['logs', name], true).slice(-4000)}`);
	} finally {
		run(['rm', '-f', name], true);
		rmSync(root, { recursive: true, force: true });
	}
}

const only = new Set(process.argv.slice(2));
const entries = aiCatalogue.filter((e) => FIRST_PARTY.has(e.engine) && (only.size === 0 || only.has(e.id)));
if (entries.length === 0) throw new Error('no matching first-party catalogue entries');

const failures: string[] = [];
let port = 18_800;
for (const entry of entries) {
	const started = Date.now();
	try {
		await smoke(entry, port++);
		console.log(`ok   ${entry.id} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
	} catch (error) {
		failures.push(entry.id);
		console.error(`FAIL ${entry.id}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
if (failures.length > 0) {
	console.error(`\n${failures.length} catalogue model(s) do not start in their engine: ${failures.join(', ')}`);
	process.exit(1);
}
