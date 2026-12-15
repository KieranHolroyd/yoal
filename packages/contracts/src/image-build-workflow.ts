import { PIPELINE_WORKFLOW_DIR } from './pipeline.ts';

/**
 * Dockerfile imports (D392): the implicit workflow a container project built from git runs.
 *
 * Yoal does not commit anything to the repository. The project's pipeline link stores this
 * config; on a push the engine renders it next to the repository's own `.yoal/workflows` files,
 * so the build runs exactly like a hand-written one-job workflow: `yoal/checkout`, then
 * `yoal/build-image` (the per-job rootless BuildKit sidecar, W6) pushing to this install's
 * registry, then `yoal/deploy` of the pushed digest. A file the repository commits at the same
 * path wins, which is how a person takes the workflow over.
 */
export interface ImageBuildConfig {
	/** The branch whose pushes build and deploy. */
	branch: string;
	/** The build context, relative to the repository root (`.` for the root). */
	rootDir: string;
	/** The Dockerfile, relative to `rootDir`. */
	dockerfile: string;
	/** `<org slug>/<project slug>` in the registry. */
	repository: string;
	/** The project the image deploys to (linked to the pipeline repository). */
	project: string;
}

/** Workflow paths Yoal renders; `yoal-image-<project>.yml` under the workflow directory. */
export function imageBuildWorkflowPath(project: string): string {
	return `${PIPELINE_WORKFLOW_DIR}/yoal-image-${project}.yml`;
}

const SAFE_PATH = /^(?:\.|[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*)$/;
const SAFE_BRANCH = /^[A-Za-z0-9_.@+/-]{1,255}$/;
const SAFE_SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** Why a config cannot be rendered safely (paths with expressions, quotes, `..`), or null. */
export function imageBuildConfigIssue(config: ImageBuildConfig): string | null {
	if (!SAFE_BRANCH.test(config.branch) || config.branch.includes('..')) return `Branch "${config.branch}" cannot be built from an implicit workflow.`;
	for (const [label, value] of [
		['Root directory', config.rootDir],
		['Dockerfile', config.dockerfile],
	] as const)
		if (!SAFE_PATH.test(value) || value.split('/').includes('..')) return `${label} "${value}" must be a plain path inside the repository.`;
	if (config.dockerfile === '.') return 'The Dockerfile must name a file.';
	const [org, name, ...rest] = config.repository.split('/');
	if (!org || !name || rest.length || !SAFE_SLUG.test(name) || !/^[a-z0-9][a-z0-9._-]*$/.test(org)) return `"${config.repository}" is not a registry repository name.`;
	if (!SAFE_SLUG.test(config.project)) return `"${config.project}" is not a project slug.`;
	return null;
}

/** JSON strings are valid YAML double-quoted scalars, so every value is quoted that way. */
const q = (value: string) => JSON.stringify(value);

export function renderImageBuildWorkflow(config: ImageBuildConfig): string {
	const issue = imageBuildConfigIssue(config);
	if (issue) throw new Error(issue);
	const context = config.rootDir === '.' ? '.' : config.rootDir;
	const file = context === '.' ? config.dockerfile : `${context}/${config.dockerfile}`;
	return [
		'# Rendered by Yoal for a Dockerfile import (docs/GITHUB.md §9.1). Commit a file at this path to replace it.',
		`name: ${q(`Image for ${config.project}`)}`,
		'on:',
		'  push:',
		`    branches: [${q(config.branch)}]`,
		'  workflow_dispatch: {}',
		'concurrency:',
		`  group: ${q(`yoal-image-${config.project}`)}`,
		'  cancel-in-progress: true',
		'jobs:',
		'  image:',
		'    name: Build and deploy the image',
		'    runs-on: [linux]',
		'    steps:',
		'      - uses: yoal/checkout@v1',
		'      - id: image',
		'        uses: yoal/build-image@v1',
		'        with:',
		`          context: ${q(context)}`,
		`          file: ${q(file)}`,
		// The repository name is checked above, so it needs no escaping inside the quotes.
		`          tags: "registry/${config.repository}:\${{ yoal.sha }}"`,
		'          cache: "true"',
		'      - uses: yoal/deploy@v1',
		'        with:',
		`          project: ${q(config.project)}`,
		'          image: "${{ steps.image.outputs.image }}"',
		'          promote: "true"',
		`          message: ${q(`Built ${config.branch} from ${file}`)}`,
		'',
	].join('\n');
}
