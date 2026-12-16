import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, suggestedDmarc } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';
import type { EmailDnsResolver } from './email.ts';

const DAY = 86_400_000;

describe('email deliverability and the DMARC ramp (D417, D418)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-email-deliverability-'));
	const opened = createDb({ path: ':memory:' });
	let clock = Date.parse('2026-12-01T10:00:00Z');
	const txt = new Map<string, string[]>();
	const dns: EmailDnsResolver = {
		resolveTxt: async (name) => (txt.get(name) ?? []).map((value) => [value]),
		resolveMx: async () => [],
		reverse: async () => [],
	};
	const core: Core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		email: { dns },
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			now: () => clock,
			features: { ...DEFAULT_FEATURES, EMAIL: true },
		},
	});
	const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
	afterAll(() => {
		opened.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test('reports each record with its fix, then ramps DMARC only as DNS follows', async () => {
		const created = await core.email.createDomain(owner, { name: 'acme.test', sending: true, autoDns: false });
		const report = await core.email.deliverability(owner, 'acme.test');
		expect(report.checks.map((check) => [check.key, check.state])).toEqual([
			['spf', 'fail'],
			['dkim', 'fail'],
			['dmarc', 'fail'],
			['ptr', 'warn'],
			['mx', 'warn'],
		]);
		const dkim = report.checks.find((check) => check.key === 'dkim')!.fix!;

		// Publish what the card says, at "monitor".
		txt.set(dkim.name, [dkim.value]);
		txt.set('acme.test', [report.checks.find((check) => check.key === 'spf')!.fix!.value]);
		txt.set('_dmarc.acme.test', [suggestedDmarc('acme.test')]);
		const started = await core.email.startDmarcRamp(owner, 'acme.test', { days: 3 });
		expect(started.status).toBe('verified');
		expect(started.dmarcRamp).toMatchObject({ stage: 0, days: 3, complete: false });
		expect(created.dmarcRamp).toBeNull();

		// Not due yet.
		clock += 2 * DAY;
		expect((await core.email.checkDomain(owner, 'acme.test')).dmarcRamp?.stage).toBe(0);
		clock += 1 * DAY;
		const advanced = await core.email.checkDomain(owner, 'acme.test');
		expect(advanced.dmarcRamp).toMatchObject({ stage: 1, record: 'v=DMARC1; p=quarantine; pct=25; rua=mailto:dmarc@acme.test' });
		// The zone is not ours, so the ramp waits for the owner to publish stage 1.
		clock += 5 * DAY;
		expect((await core.email.checkDomain(owner, 'acme.test')).dmarcRamp?.stage).toBe(1);
		const waiting = await core.email.deliverability(owner, 'acme.test');
		expect(waiting.rampWaiting).toContain('Public DNS');
		expect(waiting.checks.find((check) => check.key === 'dmarc')).toMatchObject({ state: 'warn', fix: { value: advanced.dmarcRamp!.record } });
		txt.set('_dmarc.acme.test', [advanced.dmarcRamp!.record]);
		expect((await core.email.checkDomain(owner, 'acme.test')).dmarcRamp?.stage).toBe(2);

		expect(core.email.stopDmarcRamp(owner, 'acme.test').dmarcRamp).toBeNull();
		txt.set('_dmarc.acme.test', ['v=DMARC1; p=reject']);
		await expect(core.email.startDmarcRamp(owner, 'acme.test')).rejects.toThrow('already enforces');
	});
});
