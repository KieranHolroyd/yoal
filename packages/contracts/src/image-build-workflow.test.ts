import { describe, expect, test } from 'bun:test';
import { imageBuildConfigIssue, imageBuildWorkflowPath, renderImageBuildWorkflow } from './image-build-workflow.ts';
import { parseWorkflow } from './pipeline-workflow.ts';
import { parsePipelineActionRef } from './pipeline-workflow.ts';

const config = { branch: 'main', rootDir: 'services/api', dockerfile: 'Dockerfile', repository: 'acme/api', project: 'api' };

describe('implicit image workflow (D392)', () => {
	test('renders a workflow the pipeline parser accepts', () => {
		const text = renderImageBuildWorkflow(config);
		const workflow = parseWorkflow(Bun.YAML.parse(text), imageBuildWorkflowPath('api'));
		expect(workflow.on.push?.branches).toEqual(['main']);
		expect(workflow.on.workflowDispatch).toBeTruthy();
		const steps = workflow.jobs.image!.steps;
		expect(steps.map((step) => step.uses)).toEqual(['yoal/checkout@v1', 'yoal/build-image@v1', 'yoal/deploy@v1']);
		for (const step of steps) expect(parsePipelineActionRef(step.uses!).kind).toBe('builtin');
		expect(steps[1]!.with).toMatchObject({ context: 'services/api', file: 'services/api/Dockerfile', tags: 'registry/acme/api:${{ yoal.sha }}' });
		expect(steps[2]!.with).toMatchObject({ project: 'api', image: '${{ steps.image.outputs.image }}', promote: 'true' });
	});

	test('the repository root is the context', () => {
		const text = renderImageBuildWorkflow({ ...config, rootDir: '.', dockerfile: 'docker/Dockerfile.prod' });
		expect(text).toContain('context: "."');
		expect(text).toContain('file: "docker/Dockerfile.prod"');
	});

	test('refuses values that could smuggle expressions or leave the checkout', () => {
		expect(imageBuildConfigIssue({ ...config, branch: 'x${{ secrets.A }}' })).not.toBeNull();
		expect(imageBuildConfigIssue({ ...config, rootDir: '../etc' })).not.toBeNull();
		expect(imageBuildConfigIssue({ ...config, dockerfile: 'Docker"file' })).not.toBeNull();
		expect(imageBuildConfigIssue({ ...config, repository: 'acme/api/extra' })).not.toBeNull();
		expect(() => renderImageBuildWorkflow({ ...config, branch: 'a b' })).toThrow();
		expect(imageBuildConfigIssue(config)).toBeNull();
	});
});
