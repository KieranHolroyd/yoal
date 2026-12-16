import { describe, expect, test } from 'bun:test';
import type { MailHostnames } from '@yoal/contracts';
import type { DeliveryItem, DeliveryResult } from './deliver.ts';
import type { MailPolicy } from './policy.ts';
import { DeliveryQueue, type QueueOptions } from './queue.ts';
import { Shaper } from './shaping.ts';
import type { Spool, SpoolMessage, SpoolRecipient } from './spool.ts';

const NOW = 1_700_000_000_000;
const FIVE_MINUTES = 5 * 60_000;

function fixture(recipientCount: number) {
	const message: SpoolMessage = {
		id: 'msg-1',
		orgId: 'org-1',
		projectId: null,
		from: 'sender@example.org',
		source: 'api',
		tags: {},
		sizeBytes: 10,
		createdAt: NOW,
	};
	const recipients: SpoolRecipient[] = Array.from({ length: recipientCount }, (_, index) => ({
		messageId: message.id,
		index,
		address: `user${index}@gmail.com`,
		domain: 'gmail.com',
		status: 'queued',
		attempts: 0,
		nextAttemptAt: 0,
		lastResponse: null,
	}));
	const settled: Array<{ recipient: SpoolRecipient; status: string }> = [];
	const spool = {
		due: () => recipients,
		message: () => message,
		body: () => Buffer.from('Subject: test\r\n\r\nhello'),
		settle: (recipient: SpoolRecipient, update: { status: string }) => {
			settled.push({ recipient, status: update.status });
		},
	} as unknown as Spool;
	const policy = { state: { paused: false } } as unknown as MailPolicy;
	const hostnames = (): MailHostnames => ({ helo: 'mx.example.net', bounce: 'bounce.example.net' }) as MailHostnames;
	// Gmail answers every recipient in the batch with the same 421 throttle reply.
	const deliver = async (_domain: string, items: DeliveryItem[]): Promise<DeliveryResult[]> =>
		items.map((item) => ({
			key: item.key,
			outcome: { kind: 'transient', bounceClass: 'throttled' },
			response: '421 4.7.28 Gmail has detected an unusual rate of unsolicited mail',
			remoteHost: null,
			tls: null,
		}));
	return { spool, policy, hostnames, deliver, settled };
}

describe('DeliveryQueue provider throttling', () => {
	test('a throttled batch backs the provider off once, not once per recipient', async () => {
		const { spool, policy, hostnames, deliver, settled } = fixture(8);
		const shaper = new Shaper(() => NOW);
		const queue = new DeliveryQueue({
			spool,
			policy,
			shaper,
			delivery: {} as QueueOptions['delivery'],
			hostnames,
			now: () => NOW,
			deliver,
		});

		await queue.tick();
		while (queue.busy) await Bun.sleep(1);

		// Every recipient is deferred, and the provider is blocked for the first backoff step only.
		expect(settled).toHaveLength(8);
		expect(settled.every((entry) => entry.status === 'deferred')).toBe(true);
		expect(shaper.blockedUntil('google') - NOW).toBe(FIVE_MINUTES);
	});
});
