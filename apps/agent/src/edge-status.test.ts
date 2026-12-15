import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heartbeatSchema } from '@yoal/contracts';
import { CertProbe, certIssuer } from './certs.ts';
import { EdgeStatusTracker, caddyGroups } from './edge-status.ts';

/** The heartbeat's edge report (D442). */
const NOW = Date.parse('2026-12-15T10:00:00Z');
const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function proc(processes: Array<{ pid: number; comm: string; gid: number; groups: number[] }>): string {
	const root = mkdtempSync(join(tmpdir(), 'yoal-proc-'));
	dirs.push(root);
	for (const entry of processes) {
		mkdirSync(join(root, String(entry.pid)));
		writeFileSync(join(root, String(entry.pid), 'comm'), `${entry.comm}\n`);
		writeFileSync(
			join(root, String(entry.pid), 'status'),
			`Name:\t${entry.comm}\nUid:\t998\t998\t998\t998\nGid:\t${entry.gid}\t${entry.gid}\t${entry.gid}\t${entry.gid}\nGroups:\t${entry.groups.join(' ')} \n`,
		);
	}
	mkdirSync(join(root, 'self'));
	return root;
}

describe('caddyGroups', () => {
	test('a Caddy in the agent group passes; one without it fails with the numbers', async () => {
		const good = proc([
			{ pid: 10, comm: 'bash', gid: 0, groups: [] },
			{ pid: 42, comm: 'caddy', gid: 997, groups: [997, 990] },
		]);
		expect(await caddyGroups(990, good)).toEqual({ ok: true, detail: 'caddy pid 42 has gid 990.' });
		const bad = proc([{ pid: 42, comm: 'caddy', gid: 997, groups: [997] }]);
		const result = await caddyGroups(990, bad);
		expect(result.ok).toBe(false);
		expect(result.detail).toContain('groups 997');
		expect(result.detail).toContain('990');
	});

	test('unknown, not a failure, without /proc, without a visible Caddy or without a gid', async () => {
		expect((await caddyGroups(990, '/definitely/not/proc')).ok).toBeNull();
		expect((await caddyGroups(990, proc([{ pid: 1, comm: 'init', gid: 0, groups: [] }]))).ok).toBeNull();
		expect((await caddyGroups(null)).ok).toBeNull();
	});
});

describe('EdgeStatusTracker', () => {
	test('reports nothing before anything is known', () => {
		expect(new EdgeStatusTracker({ now: () => NOW, gid: 1 }).report()).toBeNull();
	});

	test('a rejected load is a validate verdict; an unreachable admin socket is only a failed reload', () => {
		let now = NOW;
		const edge = new EdgeStatusTracker({ now: () => now, gid: 1 });
		edge.recordLoad({ ok: true, answered: true, version: 3, durationMs: 41.6 });
		expect(edge.report()).toEqual({
			validate: { ok: true, at: new Date(NOW).toISOString(), error: null, version: 3 },
			reload: { ok: true, at: new Date(NOW).toISOString(), error: null, durationMs: 42 },
		});
		now += 1_000;
		edge.recordLoad({ ok: false, answered: false, error: new Error('connect ENOENT /run/caddy/admin.sock'), version: 4, durationMs: 5 });
		let report = edge.report()!;
		expect(report.validate).toMatchObject({ ok: true, version: 3 });
		expect(report.reload).toMatchObject({ ok: false, error: 'connect ENOENT /run/caddy/admin.sock' });
		now += 1_000;
		edge.recordLoad({ ok: false, answered: true, error: new Error('Caddy admin POST /load -> 400: loading config\ndetail'), version: 4, durationMs: 9 });
		report = edge.report()!;
		expect(report.validate).toMatchObject({ ok: false, version: 4, error: 'Caddy admin POST /load -> 400: loading config' });
		// What the agent sends is what the control plane accepts.
		const parsed = heartbeatSchema.parse({ nodeId: 'n', agentVersion: '1', actualStateVersion: 4, status: 'online', caddyOk: false, edge: report });
		expect(parsed.edge?.validate?.ok).toBe(false);
	});

	test('reads groups in the background at most once per interval, and carries certificates and the fetch', async () => {
		let now = NOW;
		let reads = 0;
		const edge = new EdgeStatusTracker({
			now: () => now,
			gid: 990,
			groupsIntervalMs: 60_000,
			readGroups: async () => {
				reads += 1;
				return { ok: false, detail: 'groups 997' };
			},
		});
		edge.refreshGroups();
		edge.refreshGroups();
		await edge.settled();
		expect(reads).toBe(1);
		now += 61_000;
		edge.refreshGroups();
		await edge.settled();
		expect(reads).toBe(2);
		edge.setCertificates([{ host: 'sites.test', notAfter: '2027-01-01T00:00:00.000Z', issuer: "Let's Encrypt R11" }, { host: 'b.test', notAfter: '2027-02-01T00:00:00.000Z' }]);
		edge.setCertificateFetch({ ok: false, at: new Date(now).toISOString(), error: 'certificates/activation -> 503' });
		const report = edge.report()!;
		expect(report.caddyGroups).toMatchObject({ ok: false, detail: 'groups 997' });
		expect(report.certificates).toEqual([
			{ host: 'sites.test', notAfter: '2027-01-01T00:00:00.000Z', issuer: "Let's Encrypt R11" },
			{ host: 'b.test', notAfter: '2027-02-01T00:00:00.000Z', issuer: null },
		]);
		expect(report.certificateFetch?.ok).toBe(false);
	});
});

describe('certificate issuer (D442)', () => {
	test('reads the issuer organisation and common name', () => {
		expect(certIssuer({ C: 'US', O: "Let's Encrypt", CN: 'R11' })).toBe("Let's Encrypt R11");
		expect(certIssuer({ CN: ['E6'] })).toBe('E6');
		expect(certIssuer(undefined)).toBeNull();
	});

	test('the probe keeps the issuer from a reader that returns it, and accepts a bare expiry', async () => {
		const probe = new CertProbe(
			() => [
				{ host: 'a.test', servername: 'a.test' },
				{ host: 'b.test', servername: 'b.test' },
			],
			async (servername) =>
				servername === 'a.test' ? { notAfter: new Date('2027-01-01T00:00:00Z'), issuer: 'R11' } : new Date('2027-02-01T00:00:00Z'),
			() => NOW,
		);
		await probe.probe();
		expect(probe.current()).toEqual([
			{ host: 'a.test', notAfter: '2027-01-01T00:00:00.000Z', issuer: 'R11' },
			{ host: 'b.test', notAfter: '2027-02-01T00:00:00.000Z' },
		]);
	});
});
