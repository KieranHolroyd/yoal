/**
 * The Overview's "Get started" checklist (D370): the steps a new organisation works through and
 * how each one is judged done, in one place. The function is pure: the caller reads the facts it
 * can see (every read is already permission-checked) and passes them in. A fact the viewer cannot
 * read is `null`, and its step is left out rather than shown as undone, so a narrow role never
 * sees a step it could neither check nor fix.
 *
 * Every link opens the page that does the step with its create dialog already open (`?new=1`).
 */

/** The card id stored in a person's dismissed cards (notification preferences, `dismissedCards`). */
export const ONBOARDING_CARD_ID = 'overview.get-started';

export type OnboardingStepId = 'node' | 'project' | 'deploy' | 'domain' | 'second-factor' | 'email' | 'backups';

export interface OnboardingFacts {
	/** Nodes online now; null when the viewer cannot see the fleet. */
	nodesOnline: number | null;
	/** Whether the viewer may enrol a node (Servers → Add a server). */
	canAddNode: boolean;
	/** Projects in the organisation (functions excluded). */
	projects: number;
	/** The newest project, the target of the deploy and domain steps. */
	firstProjectSlug: string | null;
	canCreateProject: boolean;
	/** At least one deployment went live (a production pointer, or an active or retired deployment). */
	deployed: boolean;
	/** Custom domains that are verified and serving; null when the viewer cannot read domains. */
	liveDomains: number | null;
	canCreateDomain: boolean;
	/**
	 * Whether the viewer, as an owner, has a second factor (a passkey or an authenticator app);
	 * null when the viewer is not an owner of this organisation.
	 */
	ownerSecondFactor: boolean | null;
	/** Platform mail leaves through SMTP or Yoal Email; null unless the viewer configures the platform. */
	emailConfigured: boolean | null;
	/** Platform backups go off this server; null unless the viewer configures the platform. */
	backupsConfigured: boolean | null;
}

export interface OnboardingStep {
	id: OnboardingStepId;
	title: string;
	/** What doing the step gets you, or what is still missing. */
	description: string;
	done: boolean;
	/** Optional steps are shown after the required ones and never hold the card open on their own. */
	optional: boolean;
	/** Where the step is done; null when the viewer cannot do it (the step is still shown). */
	href: string | null;
	actionLabel: string;
}

export interface OnboardingChecklist {
	steps: OnboardingStep[];
	/** Required steps done, of required steps shown. */
	done: number;
	total: number;
	/** Every required step is done: the card hides itself. */
	complete: boolean;
}

const QUICKSTART = '/docs/getting-started/quickstart';

function projectHref(slug: string, query: string): string {
	return `/projects/${encodeURIComponent(slug)}${query}`;
}

/** Build the checklist from what the viewer can see. */
export function onboardingChecklist(facts: OnboardingFacts): OnboardingChecklist {
	const steps: OnboardingStep[] = [];
	const slug = facts.firstProjectSlug;

	if (facts.nodesOnline !== null) {
		const done = facts.nodesOnline > 0;
		steps.push({
			id: 'node',
			title: 'Bring a server online',
			description: done
				? 'A machine is running the agent and serving sites.'
				: 'Sites are served once a machine runs the Yoal agent. Add one and run the command it shows.',
			done,
			optional: false,
			href: facts.canAddNode ? '/nodes?new=1' : null,
			actionLabel: 'Add a server',
		});
	}

	steps.push({
		id: 'project',
		title: 'Create a project',
		description:
			facts.projects > 0
				? 'A project owns a slug, its deployments and its production pointer.'
				: 'Start from a template, a Git repository or a blank runtime.',
		done: facts.projects > 0,
		optional: false,
		href: facts.canCreateProject ? '/new' : null,
		actionLabel: 'New project',
	});

	steps.push({
		id: 'deploy',
		title: 'Deploy for the first time',
		description: facts.deployed
			? 'Something is live. Every deployment also keeps its own preview URL.'
			: 'Deploy with yoal deploy ./dist from the CLI, ask an MCP client, or connect a Git repository.',
		done: facts.deployed,
		optional: false,
		href: slug ? projectHref(slug, '?tab=deployments') : QUICKSTART,
		actionLabel: slug ? 'Open the project' : 'Read the quickstart',
	});

	if (facts.liveDomains !== null) {
		const done = facts.liveDomains > 0;
		steps.push({
			id: 'domain',
			title: 'Add a custom domain',
			description: done
				? 'A domain of your own is verified and serving.'
				: 'Point a domain you own at a project; it gets a certificate on the first request.',
			done,
			optional: false,
			// The domain belongs to a project, so without one the first step is to create it.
			href: slug && facts.canCreateDomain ? projectHref(slug, '?tab=domains&new=1') : facts.canCreateProject ? '/new' : null,
			actionLabel: slug ? 'Add domain' : 'Create a project first',
		});
	}

	if (facts.ownerSecondFactor !== null) {
		steps.push({
			id: 'second-factor',
			title: 'Protect the owner account',
			description: facts.ownerSecondFactor
				? 'You sign in with a second factor as well as your password.'
				: 'Add a passkey or an authenticator app. Owners can change everything here.',
			done: facts.ownerSecondFactor,
			optional: false,
			href: '/settings/account',
			actionLabel: 'Add a second factor',
		});
	}

	if (facts.emailConfigured !== null) {
		steps.push({
			id: 'email',
			title: 'Set up email',
			description: facts.emailConfigured
				? 'Invitations and sign-in links reach people.'
				: 'Invitations and sign-in links are written to the server log until mail is set up.',
			done: facts.emailConfigured,
			optional: true,
			href: '/settings/notifications',
			actionLabel: 'Set up email',
		});
	}

	if (facts.backupsConfigured !== null) {
		steps.push({
			id: 'backups',
			title: 'Back up the platform off this server',
			description: facts.backupsConfigured
				? 'The platform database is copied off this server continuously.'
				: 'Add an S3-compatible bucket so a lost disk does not lose the install.',
			done: facts.backupsConfigured,
			optional: true,
			href: '/settings/backups',
			actionLabel: 'Configure backups',
		});
	}

	const required = steps.filter((step) => !step.optional);
	const done = required.filter((step) => step.done).length;
	return { steps, done, total: required.length, complete: done === required.length };
}
