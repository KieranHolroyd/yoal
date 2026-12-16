import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Principal } from '@yoal/contracts';
import { principalStub } from './principal-stub.test-support';

// `api.ts` reads the build-time version constant at module load, and only Vite defines it.
(globalThis as { __YOAL_VERSION__?: string }).__YOAL_VERSION__ ??= '0.0.0';

/**
 * `POST /api/v1/notifications/[action]` (docs/NOTIFICATIONS.md §3.3). Only the four receipt states
 * are actions: an inherited `Object.prototype` key such as `constructor` must be a 404 before the
 * body is read, not a `mark` call with a function as the state.
 */

const marks: Array<{ scope: unknown; state: unknown }> = [];
const fakeCore = {
	inbox: {
		notifications: {
			mark: (_principal: Principal, scope: unknown, state: unknown) => {
				marks.push({ scope, state });
				return { updated: 1 };
			},
			snooze: () => ({ updated: 0 })
		}
	}
};

mock.module('./core.js', () => ({ core: fakeCore }));
mock.module('./core', () => ({ core: fakeCore }));
mock.module('./principal', () => principalStub());
mock.module('./principal.js', () => principalStub());

const { POST } = await import('../../routes/api/v1/notifications/[action]/+server.ts');

const principal = { kind: 'user', userId: 'u1', orgId: 'o1', permissions: new Set<string>() } as unknown as Principal;

async function call(action: string, body: unknown = { all: true }) {
	const request = new Request(`https://control.test/api/v1/notifications/${action}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	const response = (await POST({ request, params: { action }, locals: { principal } } as never)) as Response;
	return { status: response.status };
}

beforeEach(() => {
	marks.length = 0;
});

describe('notification action route', () => {
	test('marks all notifications with a valid receipt state', async () => {
		expect((await call('read')).status).toBe(200);
		expect(marks).toEqual([{ scope: 'all', state: 'read' }]);
	});

	test.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'])(
		'%s is an unknown action (404), not an inherited function state',
		async (action) => {
			expect((await call(action)).status).toBe(404);
			expect(marks).toEqual([]);
		}
	);
});
