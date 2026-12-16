import { describe, expect, test } from 'bun:test';
import { onboardingChecklist, type OnboardingFacts } from './onboarding.ts';

/** A brand-new organisation seen by its owner, who also runs the install. */
const fresh: OnboardingFacts = {
	nodesOnline: 0,
	canAddNode: true,
	projects: 0,
	firstProjectSlug: null,
	canCreateProject: true,
	deployed: false,
	liveDomains: 0,
	canCreateDomain: true,
	ownerSecondFactor: false,
	emailConfigured: false,
	backupsConfigured: false
};

const ids = (facts: OnboardingFacts) => onboardingChecklist(facts).steps.map((step) => step.id);

describe('onboardingChecklist', () => {
	test('a fresh organisation gets every step, required first, nothing done', () => {
		const list = onboardingChecklist(fresh);
		expect(list.steps.map((step) => step.id)).toEqual([
			'node',
			'project',
			'deploy',
			'domain',
			'second-factor',
			'email',
			'backups'
		]);
		expect(list.steps.every((step) => !step.done)).toBe(true);
		expect(list.total).toBe(5);
		expect(list.done).toBe(0);
		expect(list.complete).toBe(false);
		expect(list.steps.filter((step) => step.optional).map((step) => step.id)).toEqual(['email', 'backups']);
	});

	test('each step links to its page with the create dialog open', () => {
		const href = Object.fromEntries(onboardingChecklist(fresh).steps.map((step) => [step.id, step.href]));
		expect(href.node).toBe('/nodes?new=1');
		expect(href.project).toBe('/new');
		// No project yet: the deploy step teaches the CLI, the domain step sends you to create one.
		expect(href.deploy).toBe('/docs/getting-started/quickstart');
		expect(href.domain).toBe('/new');
		expect(href['second-factor']).toBe('/settings/account');
		expect(href.email).toBe('/settings/notifications');
		expect(href.backups).toBe('/settings/backups');
	});

	test('with a project, deploy and domain steps point at it', () => {
		const list = onboardingChecklist({ ...fresh, projects: 1, firstProjectSlug: 'my site' });
		const href = Object.fromEntries(list.steps.map((step) => [step.id, step.href]));
		expect(href.deploy).toBe('/projects/my%20site?tab=deployments');
		expect(href.domain).toBe('/projects/my%20site?tab=domains&new=1');
		expect(list.steps.find((step) => step.id === 'project')?.done).toBe(true);
	});

	test('the checks: online node, a project, a live deploy, a live domain, a second factor', () => {
		const list = onboardingChecklist({
			...fresh,
			nodesOnline: 1,
			projects: 2,
			firstProjectSlug: 'site',
			deployed: true,
			liveDomains: 1,
			ownerSecondFactor: true
		});
		expect(list.done).toBe(5);
		expect(list.complete).toBe(true);
		// Optional steps never hold the card open on their own.
		expect(list.steps.filter((step) => !step.done).map((step) => step.id)).toEqual(['email', 'backups']);
	});

	test('a pending domain is not done; an offline fleet is not done', () => {
		const list = onboardingChecklist({ ...fresh, nodesOnline: 0, liveDomains: 0 });
		expect(list.steps.find((step) => step.id === 'node')?.done).toBe(false);
		expect(list.steps.find((step) => step.id === 'domain')?.done).toBe(false);
	});

	test('facts the viewer cannot read leave their steps out', () => {
		expect(
			ids({
				...fresh,
				nodesOnline: null,
				liveDomains: null,
				ownerSecondFactor: null,
				emailConfigured: null,
				backupsConfigured: null
			})
		).toEqual(['project', 'deploy']);
	});

	test('steps the viewer cannot do have no link', () => {
		const list = onboardingChecklist({
			...fresh,
			canAddNode: false,
			canCreateProject: false,
			canCreateDomain: false,
			projects: 1,
			firstProjectSlug: 'site'
		});
		const href = Object.fromEntries(list.steps.map((step) => [step.id, step.href]));
		expect(href.node).toBeNull();
		expect(href.project).toBeNull();
		expect(href.domain).toBeNull();
		// Opening a project to deploy needs no create permission.
		expect(href.deploy).toBe('/projects/site?tab=deployments');
	});
});
