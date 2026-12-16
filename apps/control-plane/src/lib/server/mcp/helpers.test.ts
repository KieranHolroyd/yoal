import { describe, expect, mock, test } from 'bun:test';
import type { OperationItemView, OperationView, Principal } from '@yoal/contracts';

/**
 * `operationResult` must report every item of a bulk operation, not just the first page. The fake
 * `core.operations.items` pages like the real one (cursor on `seq`, default limit 200, max 1000).
 */

const items: OperationItemView[] = Array.from({ length: 500 }, (_, index) => {
	const seq = index + 1;
	const failed = seq > 200 && seq % 100 === 0; // failures past the first 200 items
	return {
		seq,
		category: null,
		targetKind: 'project',
		targetId: `prj_${seq}`,
		label: `project-${seq}`,
		verdict: 'ok',
		reason: null,
		flags: [],
		status: failed ? 'failed' : 'succeeded',
		error: failed ? `boom ${seq}` : null,
		bytes: null,
	};
});

const fakeCore = {
	operations: {
		items: (_principal: Principal, _id: string, options: { after?: number; limit?: number } = {}) => {
			const after = options.after ?? 0;
			const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
			const rest = items.filter((item) => item.seq > after);
			const page = rest.slice(0, limit);
			return { items: page, cursor: page.at(-1)?.seq ?? after, hasMore: rest.length > limit };
		},
	},
};

mock.module('../core', () => ({ core: fakeCore }));

const { operationResult } = await import('./helpers');

const operation = { id: 'op_1', status: 'succeeded' } as unknown as OperationView;
const principal = {} as Principal;

describe('operationResult', () => {
	test('reports every succeeded and failed item of a bulk operation, past the first page', () => {
		const result = operationResult(principal, operation);
		expect(result.succeeded).toHaveLength(500 - 3);
		expect(result.failed.map((entry) => entry.error)).toEqual(['boom 300', 'boom 400', 'boom 500']);
	});
});
