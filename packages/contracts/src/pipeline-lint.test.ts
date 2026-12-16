import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lintWorkflowText, workflowUses } from './pipeline-lint.ts';

const fixture = (name: string) => readFileSync(join(import.meta.dir, '..', 'fixtures', 'pipeline-lint', name), 'utf8');
const lint = (name: string) => lintWorkflowText(fixture(name), `.yoal/workflows/${name}`, (text) => Bun.YAML.parse(text));

describe('lintWorkflowText (D394)', () => {
	test('a valid workflow passes and lists every uses: with its kind', () => {
		const result = lint('good.yml');
		expect(result.issues).toEqual([]);
		expect(result.ok).toBe(true);
		expect(result.name).toBe('CI');
		expect(result.jobs).toEqual(['test']);
		expect(result.uses.map((entry) => entry.kind)).toEqual(['builtin', 'remote', 'remote', 'local']);
		expect(result.uses[1]!.message).toContain('pinned commit');
		expect(result.uses[2]!.message).toContain('pin a full commit SHA');
		expect(result.uses[3]!.path).toBe('jobs.test.steps[3].uses');
	});

	test('unknown built-ins, Docker actions and missing refs are issues at the step', () => {
		const result = lint('bad-uses.yml');
		expect(result.ok).toBe(false);
		const paths = result.issues.map((issue) => issue.path);
		for (const index of [0, 1, 2]) expect(paths).toContain(`jobs.build.steps[${index}].uses`);
		expect(new Set(paths).size).toBe(paths.length);
		expect(result.uses.every((entry) => entry.kind === 'invalid')).toBe(true);
		expect(result.issues.find((issue) => issue.path === 'jobs.build.steps[0].uses')!.message).toContain('Unknown built-in action');
	});

	test('schema errors keep the job list', () => {
		const result = lint('bad-schema.yml');
		expect(result.ok).toBe(false);
		expect(result.jobs).toEqual(['build']);
		expect(result.issues.some((issue) => issue.path.includes('timeout-minutes'))).toBe(true);
	});

	test('YAML errors are one issue', () => {
		const result = lint('bad-yaml.yml');
		expect(result.ok).toBe(false);
		expect(result.issues).toHaveLength(1);
		expect(result.issues[0]!.message.startsWith('YAML:')).toBe(true);
	});

	test('reusable workflow calls are listed; odd shapes never throw', () => {
		expect(workflowUses({ jobs: { call: { uses: './.yoal/workflows/x.yml' } } })[0]).toEqual({
			path: 'jobs.call.uses',
			uses: './.yoal/workflows/x.yml',
			kind: 'workflow',
			message: 'Calls a workflow in this repository',
		});
		expect(workflowUses(null)).toEqual([]);
		expect(workflowUses({ jobs: { a: { steps: [null, 3, { uses: 7 }] } } })).toEqual([]);
	});
});
