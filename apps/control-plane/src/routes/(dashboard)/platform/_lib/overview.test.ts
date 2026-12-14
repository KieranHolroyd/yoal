import { describe, expect, test } from 'bun:test';
import {
	haCard,
	nodesCard,
	platformAttention,
	updatesCard,
	type AttentionInput,
	type NodeFacts
} from './overview.ts';
import type { SectionId } from '../../settings/_lib/sections.js';

const everything = new Set<SectionId>([
	'nodes',
	'updates',
	'high-availability',
	'storage',
	'backups',
	'notifications',
	'domains',
	'maintenance'
]);

const fleet: NodeFacts = {
	total: 3,
	online: 3,
	offline: 0,
	draining: 0,
	versions: [{ version: '0.20.1', count: 3 }],
	target: '0.20.1',
	behind: 0,
	rollout: null,
	problems: []
};

/** A healthy install: every subsystem set up and nothing pending. */
const healthy: AttentionInput = {
	nodes: fleet,
	updates: {
		current: '0.20.1',
		channel: 'canary',
		availability: 'ready',
		inFlight: false,
		approval: null
	},
	available: null,
	ha: { profile: 'ha', blockers: 0, warnings: 0, first: null },
	storage: {
		onboarding: 'done',
		tiers: {
			fast: { disks: 1, sizeBytes: 100, freeBytes: 50 },
			bulk: { disks: 0, sizeBytes: 0, freeBytes: 0 }
		},
		unhealthy: []
	},
	setup: { email: true, alerts: true },
	backups: { label: 'Protected', tone: 'success', detail: '' },
	notices: [],
	open: everything
};

describe('platformAttention', () => {
	test('a healthy install has nothing to list', () => {
		expect(platformAttention(healthy)).toEqual([]);
	});

	test('choices are not problems: HA off, backups saved for a dev server, checks still running', () => {
		expect(
			platformAttention({
				...healthy,
				ha: { profile: 'single', blockers: 2, warnings: 1, first: 'The store is on one node' },
				backups: { label: 'Saved locally', tone: 'neutral', detail: '' },
				available: undefined
			})
		).toEqual([]);
		expect(platformAttention({ ...healthy, backups: undefined })).toEqual([]);
	});

	test('problems come first, then pending work', () => {
		const items = platformAttention({
			...healthy,
			available: { current: '0.20.1', latest: '0.20.2' },
			setup: { email: false, alerts: true },
			ha: { profile: 'ha', blockers: 1, warnings: 0, first: 'Registry blobs live on one node' },
			backups: { label: 'Failing', tone: 'danger', detail: 'Litestream is failed.' }
		});
		expect(items.map((item) => [item.id, item.tone, item.section])).toEqual([
			['ha:blockers', 'danger', 'high-availability'],
			['backups', 'danger', 'backups'],
			['setup:email', 'warning', 'notifications'],
			['update:available', 'info', 'updates']
		]);
		expect(items[0]!.detail).toBe('Registry blobs live on one node.');
	});

	test('an update waiting for approval replaces "available"', () => {
		const items = platformAttention({
			...healthy,
			updates: { ...healthy.updates!, approval: '0.21.0' },
			available: { current: '0.20.1', latest: '0.21.0' }
		});
		expect(items.map((item) => item.id)).toEqual(['update:approval']);
	});

	test('nodes behind are reported unless a rollout is already dealing with them', () => {
		const behind = { ...fleet, behind: 2 };
		expect(platformAttention({ ...healthy, nodes: behind }).map((item) => item.id)).toEqual([
			'nodes:behind'
		]);
		const running = { status: 'running', targetVersion: '0.20.1', detail: null } as const;
		expect(platformAttention({ ...healthy, nodes: { ...behind, rollout: running } })).toEqual([]);
		const paused = { ...running, status: 'paused' } as const;
		expect(
			platformAttention({ ...healthy, nodes: { ...behind, rollout: paused } }).map(
				(item) => item.id
			)
		).toEqual(['nodes:rollout']);
	});

	test('only sections the viewer may open are linked', () => {
		const disk = {
			id: 'disk:n1',
			tone: 'warning',
			title: 'edge is 93% full',
			detail: null,
			section: 'maintenance'
		} as const;
		const items = platformAttention({
			...healthy,
			nodes: { ...fleet, problems: [disk] },
			setup: { email: false, alerts: false },
			open: new Set<SectionId>(['nodes'])
		});
		// The disk warning falls back to Nodes; the owner-only setup items are dropped.
		expect(items.map((item) => [item.id, item.section])).toEqual([['disk:n1', 'nodes']]);
	});
});

describe('cards', () => {
	test('nodes: offline outranks everything, and versions in use are listed', () => {
		const card = nodesCard({
			...fleet,
			online: 2,
			offline: 1,
			behind: 1,
			versions: [
				{ version: '0.20.1', count: 2 },
				{ version: null, count: 1 }
			]
		});
		expect(card.tone).toBe('danger');
		expect(card.label).toBe('1 offline');
		expect(card.lines).toEqual(['2 of 3 online', '2 on 0.20.1 · 1 on an unreported version']);
		expect(nodesCard(fleet)).toMatchObject({ tone: 'success', label: 'All online' });
	});

	test('updates: checking until the release check answers', () => {
		const updates = healthy.updates!;
		expect(updatesCard(updates, undefined).label).toBe('Checking');
		expect(updatesCard(updates, null)).toMatchObject({ tone: 'success', label: 'Up to date' });
		expect(updatesCard(updates, { current: '0.20.1', latest: '0.20.2' }).label).toBe(
			'0.20.2 available'
		);
		expect(updatesCard({ ...updates, inFlight: true }, null).label).toBe('Updating');
	});

	test('high availability: single is off, blockers are degraded', () => {
		expect(
			haCard({ profile: 'single', blockers: 1, warnings: 0, first: 'x' }, 'Single').label
		).toBe('Off');
		expect(haCard({ profile: 'ha', blockers: 2, warnings: 0, first: 'x' }, 'HA')).toMatchObject({
			tone: 'danger',
			label: 'Degraded',
			lines: ['Profile: HA', 'x, and 1 more.']
		});
		expect(haCard({ profile: 'ha', blockers: 0, warnings: 0, first: null }, 'HA').tone).toBe(
			'success'
		);
	});
});
