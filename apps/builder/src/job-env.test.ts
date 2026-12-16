import { expect, test } from 'bun:test';
import { jobBuildEnv } from './job-env.ts';

test('only allowed, plain build variables reach the sandbox (D393)', () => {
	expect(jobBuildEnv({ env: { YOAL_PROJECT_SECRETS: 'API_KEY,DB_URL', PATH: '/tmp/evil', LD_PRELOAD: 'x' } })).toEqual({ YOAL_PROJECT_SECRETS: 'API_KEY,DB_URL' });
	expect(jobBuildEnv({ env: { YOAL_PROJECT_SECRETS: 'A;rm -rf /' } })).toEqual({});
	expect(jobBuildEnv({})).toEqual({});
});
