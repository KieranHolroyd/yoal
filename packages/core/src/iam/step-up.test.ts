import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import {
	STEP_UP_WINDOW_MS,
	StepUpRequiredError,
	permissionCatalog,
	type Principal,
	type StepUpVerification,
} from '@yoal/contracts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { buildPrincipal } from '../orgs.ts';
import { ForbiddenError } from '../errors.ts';
import { stepUpEnabled, tokenRuleRefuses } from './step-up.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-step-up-'));
const opened = createDb({ path: ':memory:' });
const org = { type: 'org' } as const;
let now = Date.parse('2026-11-08T12:00:00Z');
let core: Core;

function open(): Core {
	return createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			now: () => now,
		},
	});
}

function principal(
	overrides: Partial<Parameters<typeof buildPrincipal>[0]> = {},
	verification?: StepUpVerification,
): Principal {
	const built = buildPrincipal({
		kind: 'user',
		userId: 'user_1',
		orgId: 'org_1',
		role: 'owner',
		...overrides,
	});
	if (verification) built.verification = verification;
	return built;
}

/** Run a check and return the error it threw, so its fields can be asserted. */
function caught(run: () => void): unknown {
	try {
		run();
		return undefined;
	} catch (error) {
		return error;
	}
}

beforeEach(() => {
	now = Date.parse('2026-11-08T12:00:00Z');
	opened.sqlite.exec(`
		DELETE FROM iam_bindings;
		DELETE FROM iam_group_members;
		DELETE FROM iam_groups;
		DELETE FROM iam_roles;
		DELETE FROM iam_guardrails;
		DELETE FROM iam_state;
		CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);
		DELETE FROM member;
	`);
	core = open();
	// The suite drives the flag explicitly; `bun test` and headless runs leave it unset.
	delete process.env.YOAL_STEP_UP;
});

afterAll(() => {
	delete process.env.YOAL_STEP_UP;
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('step-up enforcement flag', () => {
	test('with the flag on, a window permission without verification is denied', () => {
		process.env.YOAL_STEP_UP = '1';
		const error = caught(() =>
			core.ctx.iam.require(principal(), 'database:credentials', org),
		);
		expect(error).toBeInstanceOf(StepUpRequiredError);
		expect((error as StepUpRequiredError).permission).toBe('database:credentials');
		expect((error as StepUpRequiredError).level).toBe('window');
	});
});

describe('step-up window', () => {
	beforeEach(() => {
		process.env.YOAL_STEP_UP = '1';
	});

	test('a stale verification is denied at the window edge', () => {
		const stale = principal(
			{},
			{ at: now - STEP_UP_WINDOW_MS, class: 'strong', strongest: 'strong' },
		);
		expect(caught(() => core.ctx.iam.require(stale, 'database:credentials', org))).toBeInstanceOf(
			StepUpRequiredError,
		);
	});

	test('a basic verification is not enough once a strong factor is enrolled', () => {
		const underVerified = principal({}, { at: now - 60_000, class: 'basic', strongest: 'strong' });
		expect(
			caught(() => core.ctx.iam.require(underVerified, 'database:credentials', org)),
		).toBeInstanceOf(StepUpRequiredError);
	});
});

describe('step-up default (D481)', () => {
	test('on unless opted out, with the dev password-login and bun-test carve-outs', () => {
		expect(stepUpEnabled({})).toBe(true);
		expect(stepUpEnabled({ YOAL_STEP_UP: '0' })).toBe(false);
		expect(stepUpEnabled({ YOAL_STEP_UP: '1', NODE_ENV: 'test' })).toBe(true);
		expect(stepUpEnabled({ YOAL_DEV_PASSWORD_LOGIN: '1' })).toBe(false);
		expect(stepUpEnabled({ YOAL_DEV_PASSWORD_LOGIN: '1', YOAL_STEP_UP: '1' })).toBe(true);
		expect(stepUpEnabled({ NODE_ENV: 'test' })).toBe(false);
		expect(stepUpEnabled({ NODE_ENV: 'production' })).toBe(true);
	});

	test('the token rule refuses API keys and MCP for deny/session-only step-up permissions', () => {
		const deny = permissionCatalog['member:invite'];
		const allow = permissionCatalog['database:credentials'];
		expect(tokenRuleRefuses({ kind: 'apiKey' }, deny, false)).toBe(true);
		expect(tokenRuleRefuses({ kind: 'mcp' }, deny, false)).toBe(true);
		expect(tokenRuleRefuses({ kind: 'user' }, deny, false)).toBe(false);
		expect(tokenRuleRefuses({ kind: 'serviceAccount' }, deny, false)).toBe(false);
		expect(tokenRuleRefuses({ kind: 'apiKey' }, allow, false)).toBe(false);
		// A confirmed MCP write stays usable over MCP, never over an API key.
		const confirmed = permissionCatalog['serviceAccount:create'];
		expect(tokenRuleRefuses({ kind: 'mcp' }, confirmed, true)).toBe(false);
		expect(tokenRuleRefuses({ kind: 'apiKey' }, confirmed, true)).toBe(true);
	});

	test('an API key asking for a session-only permission gets a clear 403, not a silent allow', () => {
		process.env.YOAL_STEP_UP = '1';
		const error = caught(() => core.ctx.iam.require(principal({ kind: 'apiKey' }), 'member:invite', org));
		expect(error).toBeInstanceOf(ForbiddenError);
		const details = (error as ForbiddenError).details;
		expect(details?.sessionOnly).toBe(true);
		expect(details?.hint).toContain('dashboard');
		// With step-up off the token rule is off too, as before.
		process.env.YOAL_STEP_UP = '0';
		expect(caught(() => core.ctx.iam.require(principal({ kind: 'apiKey' }), 'member:invite', org))).toBeUndefined();
	});

	test('a step-up refusal says to verify again', () => {
		process.env.YOAL_STEP_UP = '1';
		const error = caught(() => core.ctx.iam.require(principal(), 'database:credentials', org));
		expect(error).toBeInstanceOf(StepUpRequiredError);
		expect((error as StepUpRequiredError).details.verifyAgain).toBe(true);
		expect((error as StepUpRequiredError).details.label).toBe('reveal database passwords and connection URLs');
	});

	test('a missing permission names the label, the caller’s role and the roles that grant it', () => {
		process.env.YOAL_STEP_UP = '0';
		const error = caught(() =>
			core.ctx.iam.require(principal({ role: 'viewer' }), 'secret:create', { type: 'project', id: 'prj_1' }),
		);
		expect(error).toBeInstanceOf(ForbiddenError);
		const details = (error as ForbiddenError).details!;
		expect(details.label).toBe('add secrets and environment variables');
		expect(details.role).toBe('viewer');
		expect(details.grantedBy).toEqual(['deployer', 'admin', 'owner']);
		expect(details.requestAccess).toEqual({
			roleId: 'deployer',
			scope: { type: 'project', id: 'prj_1' },
			durationSeconds: 4 * 60 * 60,
			reason: 'Needed to add secrets and environment variables (secret:create).',
		});
		expect((error as ForbiddenError).message).toStartWith('Missing permission secret:create');
	});
});
