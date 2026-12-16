import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mailHostnames } from '@yoal/contracts';
import type { DeliveryItem, DeliveryResult } from './deliver.ts';
import { DeliveryQueue, type QueueOptions } from './queue.ts';
import type { MailPolicy } from './policy.ts';
import { Shaper } from './shaping.ts';
import { Spool } from './spool.ts';

const HOSTS = mailHostnames('yoal.test');
const MESSAGE_ID = 'msg_0123456789abcdef';

describe('DeliveryQueue', () => {
	let dir: string;
	let spool: Spool;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'yoal-queue-'));
		spool = new Spool(dir);
	});

	afterEach(() => {
		spool.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function queueWith(deliveries: string[]): DeliveryQueue {
		const policy = { state: { paused: false }, suppress: () => undefined } as unknown as MailPolicy;
		return new DeliveryQueue({
			spool,
			policy,
			shaper: new Shaper(),
			delivery: {} as QueueOptions['delivery'],
			hostnames: () => HOSTS,
			now: () => Date.now() + 60_000,
			log: () => undefined,
			deliver: async (_domain: string, items: DeliveryItem[]): Promise<DeliveryResult[]> => {
				deliveries.push(...items.map((item) => item.key));
				return items.map((item) => ({ key: item.key, outcome: { kind: 'delivered' }, response: '250 ok', remoteHost: null, tls: null }));
			},
		});
	}

	test('a recipient whose body is missing is settled as failed, not re-selected every tick', async () => {
		spool.accept(
			{ id: MESSAGE_ID, orgId: 'org_1', projectId: null, from: 'from@yoal.test', source: 'api', tags: {} },
			Buffer.from('Subject: hi\r\n\r\nbody'),
			['someone@example.com'],
		);
		rmSync(spool.bodyPath(MESSAGE_ID));

		const delivered: string[] = [];
		const queue = queueWith(delivered);
		await queue.tick();
		while (queue.busy) await Bun.sleep(5);

		expect(delivered).toEqual([]);
		const bounces = spool.events(0, 1000).filter((event) => event.kind === 'bounced');
		expect(bounces.map((event) => event.recipient)).toEqual(['someone@example.com']);
		expect(bounces[0]?.bounceClass).toBe('other');
		// Final recipient settled, so the message row (and with it the recipient) is collected.
		expect(spool.has(MESSAGE_ID)).toBe(false);
		expect(spool.due(Date.now() + 3_600_000)).toEqual([]);

		await queue.tick();
		while (queue.busy) await Bun.sleep(5);
		expect(delivered).toEqual([]);
	});
});
