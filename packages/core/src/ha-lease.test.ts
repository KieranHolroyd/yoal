import { describe, expect, test } from 'bun:test';
import { ControlLease, MemoryConditionalStore } from './ha-lease.ts';

/** One simulated clock for the store and every node; `skew` offsets a node's wall clock only. */
function world() {
	let now = 1_000_000;
	const store = new MemoryConditionalStore(() => now);
	const node = (nodeId: string, skew = 0) => {
		const view = store.view();
		const lease = new ControlLease({ store: view, nodeId, monotonic: () => now, wallClock: () => now + skew });
		return { lease, view };
	};
	return {
		store,
		node,
		advance(ms: number) {
			now += ms;
		},
		get now() {
			return now;
		},
	};
}

describe('ControlLease (CLUSTERING §6.3)', () => {
	test('a dead primary is replaced only after expiry and 40 s of an unchanged object', async () => {
		const w = world();
		const a = w.node('a');
		const b = w.node('b');
		await a.lease.bootstrap();
		await b.lease.tick({ mayTakeOver: true });
		// a stops renewing (crashed). Expired at +30 s, but b has watched only that long.
		w.advance(35_000);
		expect((await b.lease.tick({ mayTakeOver: true })).role).toBe('standby');
		w.advance(5_000);
		const status = await b.lease.tick({ mayTakeOver: true });
		expect(status).toMatchObject({ role: 'primary', epoch: 2, holderNodeId: 'b' });
		expect(b.lease.holds()).toBe(true);
	});

	test('a primary cut off from the store fences at 20 s, before any takeover is possible', async () => {
		const w = world();
		const a = w.node('a');
		const b = w.node('b');
		await a.lease.bootstrap();
		await b.lease.tick({ mayTakeOver: true });
		a.view.partitioned = true;
		let fencedAt: number | null = null;
		let takenAt: number | null = null;
		for (let t = 0; t <= 60_000; t += 1_000) {
			w.advance(1_000);
			const sa = await a.lease.tick();
			const sb = await b.lease.tick({ mayTakeOver: true });
			if (sa.role === 'fenced' && fencedAt === null) fencedAt = t;
			if (sb.role === 'primary' && takenAt === null) takenAt = t;
			// I1: never two writers at one instant.
			expect(a.lease.holds() && b.lease.holds()).toBe(false);
		}
		expect(fencedAt).not.toBeNull();
		expect(takenAt).not.toBeNull();
		expect(fencedAt!).toBeLessThan(20_000);
		expect(takenAt!).toBeGreaterThanOrEqual(40_000 - 1_000);
		expect(takenAt! - fencedAt!).toBeGreaterThanOrEqual(15_000);
	});

	test('a stale primary that comes back is fenced and never resumes', async () => {
		const w = world();
		const a = w.node('a');
		const b = w.node('b');
		await a.lease.bootstrap();
		await b.lease.tick({ mayTakeOver: true });
		a.view.partitioned = true;
		for (let i = 0; i < 9; i++) {
			w.advance(5_000);
			await a.lease.tick();
			await b.lease.tick({ mayTakeOver: true });
		}
		expect(b.lease.status().role).toBe('primary');
		a.view.partitioned = false;
		expect((await a.lease.tick()).role).toBe('fenced');
		w.advance(120_000);
		expect((await a.lease.tick({ mayTakeOver: true })).role).toBe('fenced');
		expect(a.lease.holds()).toBe(false);
		expect(w.store.peek()).toMatchObject({ holderNodeId: 'b', epoch: 2 });
	});

	test('two standbys racing for an expired lease: exactly one wins', async () => {
		const w = world();
		const a = w.node('a');
		const b = w.node('b');
		const c = w.node('c');
		await a.lease.bootstrap();
		await b.lease.tick({ mayTakeOver: true });
		await c.lease.tick({ mayTakeOver: true });
		w.advance(45_000);
		const [sb, sc] = await Promise.all([b.lease.tick({ mayTakeOver: true }), c.lease.tick({ mayTakeOver: true })]);
		expect([sb.role, sc.role].filter((role) => role === 'primary')).toHaveLength(1);
		expect(w.store.peek()?.epoch).toBe(2);
	});

	test('a store without conditional writes fails closed', async () => {
		const w = world();
		const a = w.node('a');
		// The read works; the conditional PUT is not implemented.
		a.view.writeConditional = async () => ({ status: 501, etag: null, serverDate: w.now });
		await expect(a.lease.bootstrap()).rejects.toThrow();
		expect(a.lease.status().role).toBe('unavailable');
		const b = w.node('b');
		await b.lease.bootstrap();
		w.store.dropEtag = true;
		w.advance(5_000);
		const status = await b.lease.tick();
		expect(status.role).toBe('primary');
		expect(status.reason).toMatch(/ETag/);
		w.advance(20_000);
		expect((await b.lease.tick()).role).toBe('fenced');
	});

	test('a lost renewal (409/412) fences immediately', async () => {
		const w = world();
		const a = w.node('a');
		await a.lease.bootstrap();
		w.store.failNext = { status: 503, count: 0 };
		// Another writer replaces the object between a's read and write.
		const view = a.view;
		const realWrite = view.writeConditional.bind(view);
		view.writeConditional = async (key: string, body: string, condition: Parameters<typeof realWrite>[2]) => {
			await w.store.writeConditional(key, JSON.stringify({ epoch: 9, holderNodeId: 'x', expiresAt: w.now + 30_000 }), {
				ifMatch: (await w.store.readVersioned(key)).etag!,
			});
			return realWrite(key, body, condition);
		};
		w.advance(5_000);
		expect((await a.lease.tick()).role).toBe('fenced');
	});

	test('randomised partitions never produce two writers (I1) and the epoch only rises (I2)', async () => {
		let seed = 42;
		const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
		for (let run = 0; run < 20; run++) {
			const w = world();
			const nodes = ['a', 'b', 'c'].map((id) => w.node(id));
			await nodes[0]!.lease.bootstrap();
			let lastEpoch = 1;
			for (let step = 0; step < 400; step++) {
				w.advance(1_000 + Math.floor(random() * 4_000));
				for (const node of nodes) if (random() < 0.05) node.view.partitioned = !node.view.partitioned;
				for (const node of nodes) {
					if (random() < 0.1) continue; // a stalled tick
					await node.lease.tick({ mayTakeOver: true });
				}
				// Fenced nodes are re-seeded by an operator now and then.
				for (const node of nodes) if (node.lease.status().role === 'fenced' && random() < 0.05) node.lease.resetAfterReseed();
				expect(nodes.filter((node) => node.lease.holds()).length).toBeLessThanOrEqual(1);
				const epoch = w.store.peek()?.epoch ?? 0;
				expect(epoch).toBeGreaterThanOrEqual(lastEpoch);
				lastEpoch = epoch;
			}
		}
	});
	test('a node restarted after its own lease expired reclaims it at a new epoch, not the old one', async () => {
		const w = world();
		const first = w.node('a');
		await first.lease.bootstrap();
		// The process stops (an update, a reboot) for longer than the TTL; a new process starts.
		w.advance(5 * 60_000);
		const a = w.node('a');
		const restarted = await a.lease.tick({ mayReclaim: true });
		expect(restarted).toMatchObject({ role: 'standby', epoch: 1, holderNodeId: 'a' });
		// Same quiet window as any takeover, so an old process still renewing would reset it.
		w.advance(35_000);
		expect((await a.lease.tick({ mayReclaim: true })).role).toBe('standby');
		w.advance(5_000);
		const status = await a.lease.tick({ mayReclaim: true });
		expect(status).toMatchObject({ role: 'primary', epoch: 2, holderNodeId: 'a' });
		expect(status.reason).toBe("reclaimed this node's expired lease at epoch 2");
		expect(a.lease.holds()).toBe(true);
	});

	test('without mayReclaim a node keeps following its own expired lease', async () => {
		const w = world();
		await w.node('a').lease.bootstrap();
		w.advance(5 * 60_000);
		const a = w.node('a');
		for (let i = 0; i < 20; i++) {
			w.advance(5_000);
			expect((await a.lease.tick()).role).toBe('standby');
		}
		expect((await a.lease.tick()).reason).toBe('the lease names this node from an earlier term');
	});

	test('a lease this node released for a switchover is not reclaimed', async () => {
		const w = world();
		const a = w.node('a');
		await a.lease.bootstrap();
		await a.lease.release();
		for (let i = 0; i < 20; i++) {
			w.advance(5_000);
			expect((await a.lease.tick({ mayReclaim: true })).role).toBe('standby');
		}
		// The intended successor can still take it at once.
		const b = w.node('b');
		expect(await b.lease.tick({ mayTakeOver: true })).toMatchObject({ role: 'primary', holderNodeId: 'b' });
	});
});
