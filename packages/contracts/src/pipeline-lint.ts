import type { PipelineWorkflowIssue } from './pipeline.ts';
import { parsePipelineActionRef, parseWorkflow, PipelineWorkflowError } from './pipeline-workflow.ts';

/**
 * D394: the workflow check shared by `yoal workflow lint`, the dashboard's "Check workflows" and
 * REST. It runs the real parser (the one a trigger uses) and also lists every `uses:` so a step
 * that would fail at run time (unknown built-in, missing @ref, Docker action) shows next to the
 * line, plus remote and local actions the run will fetch, which parse fine but are worth a look.
 */

export type WorkflowUsesKind = 'builtin' | 'local' | 'remote' | 'workflow' | 'invalid';

export interface WorkflowUses {
	/** `jobs.build.steps[2].uses` or `jobs.release.uses` (a reusable workflow call). */
	path: string;
	uses: string;
	kind: WorkflowUsesKind;
	/** Why it is invalid, or what happens at run time for remote/local/workflow calls. */
	message: string | null;
}

export interface WorkflowLintResult {
	/** Repository path, `.yoal/workflows/ci.yml`. */
	file: string;
	ok: boolean;
	/** Parse errors (YAML and schema), with JSON-path-ish locations. */
	issues: PipelineWorkflowIssue[];
	name: string | null;
	jobs: string[];
	uses: WorkflowUses[];
	/** Yoal generates this file (D392); a committed file at the same path replaces it. */
	implicit?: boolean;
}

const isMap = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every `uses:` in the document, classified. Tolerates any shape; never throws. */
export function workflowUses(doc: unknown): WorkflowUses[] {
	const out: WorkflowUses[] = [];
	if (!isMap(doc) || !isMap(doc.jobs)) return out;
	for (const [jobId, job] of Object.entries(doc.jobs)) {
		if (!isMap(job)) continue;
		if (typeof job.uses === 'string') {
			const uses = job.uses.trim();
			const local = uses.startsWith('./');
			out.push({
				path: `jobs.${jobId}.uses`,
				uses,
				kind: 'workflow',
				message: local ? 'Calls a workflow in this repository' : `Calls a workflow in another repository, fetched when the run starts`,
			});
		}
		if (!Array.isArray(job.steps)) continue;
		job.steps.forEach((step, index) => {
			if (!isMap(step) || typeof step.uses !== 'string') return;
			const path = `jobs.${jobId}.steps[${index}].uses`;
			const ref = parsePipelineActionRef(step.uses);
			const uses = step.uses.trim();
			if (ref.kind === 'builtin') out.push({ path, uses, kind: 'builtin', message: null });
			else if (ref.kind === 'invalid') out.push({ path, uses, kind: 'invalid', message: ref.message });
			else if (ref.kind === 'local') out.push({ path, uses, kind: 'local', message: `Reads ./${ref.path}/action.yml from the checked-out workspace; run yoal/checkout first` });
			else
				out.push({
					path,
					uses,
					kind: 'remote',
					message: /^[0-9a-f]{40}$/i.test(ref.ref)
						? `Fetched from ${ref.owner}/${ref.repo} at a pinned commit`
						: `Fetched from ${ref.owner}/${ref.repo}@${ref.ref}; pin a full commit SHA so the code cannot change under you`,
				});
		});
	}
	return out;
}

/** Lint an already-parsed YAML document. */
export function lintWorkflowDocument(doc: unknown, file: string): WorkflowLintResult {
	const uses = workflowUses(doc);
	try {
		const workflow = parseWorkflow(doc, file);
		const issues = invalidUses(uses, []);
		return { file, ok: issues.length === 0, issues, name: workflow.name, jobs: Object.keys(workflow.jobs), uses };
	} catch (error) {
		if (!(error instanceof PipelineWorkflowError)) throw error;
		const issues = invalidUses(uses, error.issues);
		const jobs = isMap(doc) && isMap(doc['jobs']) ? Object.keys(doc['jobs']) : [];
		const name = isMap(doc) && typeof doc.name === 'string' ? doc.name : null;
		return { file, ok: false, issues, name, jobs, uses };
	}
}

/** Lint YAML text. `parseYaml` is injected: contracts runs in the browser and on Node, where Bun.YAML is absent. */
export function lintWorkflowText(text: string, file: string, parseYaml: (text: string) => unknown): WorkflowLintResult {
	let doc: unknown;
	try {
		doc = parseYaml(text);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { file, ok: false, issues: [{ path: '', message: `YAML: ${message}` }], name: null, jobs: [], uses: [] };
	}
	return lintWorkflowDocument(doc, file);
}

/** Parse issues plus an issue per invalid `uses:` the parser did not already report at that path. */
function invalidUses(uses: WorkflowUses[], issues: PipelineWorkflowIssue[]): PipelineWorkflowIssue[] {
	const seen = new Set(issues.map((issue) => issue.path));
	const extra = uses.filter((entry) => entry.kind === 'invalid' && !seen.has(entry.path)).map((entry) => ({ path: entry.path, message: entry.message ?? 'Invalid action' }));
	return [...issues, ...extra];
}
