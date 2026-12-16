import { describe, expect, test } from 'bun:test';
import type { MailHostnames } from '@yoal/contracts';
import type { MailResolver } from './dns.ts';
import type { MailPolicy } from './policy.ts';
import { DeliveryQueue } from './queue.ts';
import type { ProviderLimits, Shaper } from './shaping.ts';
import type { Spool, SpoolRecipient } from './spool.ts';

function recipient(domain: string, index = 0): SpoolRecipient {
	return { messageId: `m-${domain}`, index, address: `user@${domain}`, domain, status: 'queued', attempts: 0, nextAttemptAt: 0, lastResponse: null } as unknown as SpoolRecipient;
}

describe('DeliveryQueue shaping keys', () => {
	test('a custom domain on Google MX shares the google bucket', async () => {
		const mx: Record<string, string> = {
			'workspace-customer.example': 'aspmx.l.google.com.',
			'self-hosted.example': 'mx.self-hosted.example.',
		};
		const resolver = {
			resolveMx: async (domain: string) => [{ exchange: mx[domain]!, priority: 1 }],
		} as unknown as MailResolver;
		const keys: string[] = [];
		const shaper = {
			budget: (key: string, _limits: ProviderLimits) => {
				keys.push(key);
				return 0; // nothing is delivered: only the bucket chosen for each domain is under test
			},
			open: () => {},
			close: () => {},
		} as unknown as Shaper;
		const spool = {
			due: () => [recipient('workspace-customer.example'), recipient('self-hosted.example')],
		} as unknown as Spool;
		const queue = new DeliveryQueue({
			spool,
			policy: { state: { paused: false } } as unknown as MailPolicy,
			shaper,
			delivery: { resolver } as never,
			hostnames: () => ({ helo: 'h.example', bounce: 'b.example', mx: 'mx.example' }) as MailHostnames,
		});

		await queue.tick();

		expect(keys.sort()).toEqual(['domain:self-hosted.example', 'google']);
	});
});
