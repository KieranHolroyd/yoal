import { describe, expect, test } from 'bun:test';
import { KubernetesApiClient, usesApiVersion } from './kubernetes-api.ts';
import { removedApisBetween, type RemovedApi } from './kubernetes-removed-apis.ts';

describe('removed Kubernetes APIs (D471)', () => {
	test('only the minors after the current one, up to the target', () => {
		const kinds = removedApisBetween('1.24', '1.25').map((row) => `${row.apiVersion} ${row.kind}`);
		expect(kinds).toContain('batch/v1beta1 CronJob');
		expect(kinds).not.toContain('autoscaling/v2beta2 HorizontalPodAutoscaler');
		expect(removedApisBetween('1.25', '1.25')).toEqual([]);
		expect(removedApisBetween('1.36', '1.37')).toEqual([]);
	});

	test('an object counts when a manager or the last-applied copy used the old version', () => {
		expect(usesApiVersion({ managedFields: [{ apiVersion: 'batch/v1beta1' }] }, 'batch/v1beta1')).toBe(true);
		expect(usesApiVersion({ managedFields: [{ apiVersion: 'batch/v1' }] }, 'batch/v1beta1')).toBe(false);
		expect(
			usesApiVersion(
				{ annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"apiVersion":"batch/v1beta1","kind":"CronJob"}' } },
				'batch/v1beta1',
			),
		).toBe(true);
		expect(usesApiVersion({ annotations: { 'kubectl.kubernetes.io/last-applied-configuration': 'not json' } }, 'batch/v1beta1')).toBe(false);
	});

	test('lists each kind through its replacement and names offenders; refusals become notes', async () => {
		const removed: RemovedApi[] = [
			{ removedIn: '1.25', apiVersion: 'batch/v1beta1', kind: 'CronJob', replacement: 'batch/v1' },
			{ removedIn: '1.25', apiVersion: 'policy/v1beta1', kind: 'PodDisruptionBudget', replacement: 'policy/v1' },
		];
		const calls: string[] = [];
		const fetcher = async (url: string) => {
			const path = new URL(url).pathname;
			calls.push(new URL(url).pathname + new URL(url).search);
			const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
			if (path === '/apis/batch/v1') return reply(200, { resources: [{ name: 'cronjobs', kind: 'CronJob', namespaced: true }] });
			if (path === '/apis/policy/v1') return reply(200, { resources: [{ name: 'poddisruptionbudgets', kind: 'PodDisruptionBudget', namespaced: true }] });
			if (path === '/apis/batch/v1/cronjobs')
				return reply(200, {
					items: [
						{ metadata: { name: 'old', namespace: 'jobs', managedFields: [{ apiVersion: 'batch/v1beta1' }] } },
						{ metadata: { name: 'new', namespace: 'jobs', managedFields: [{ apiVersion: 'batch/v1' }] } },
					],
				});
			if (path === '/apis/policy/v1/poddisruptionbudgets') return reply(403, { reason: 'Forbidden' });
			return reply(404, {});
		};
		const client = new KubernetesApiClient('https://api.test', 'token', fetcher);
		const result = await client.findRemovedApiUsage(removed);
		expect(result.offending).toEqual([
			{ apiVersion: 'batch/v1beta1', kind: 'CronJob', name: 'old', namespace: 'jobs', replacement: 'batch/v1', removedIn: '1.25' },
		]);
		expect(result.notes).toEqual(['Could not list /apis/policy/v1/poddisruptionbudgets (HTTP 403: your access key cannot read it).']);
		expect(calls).toContain('/apis/batch/v1/cronjobs?limit=500');
	});
});
