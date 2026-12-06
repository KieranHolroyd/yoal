import { AI_FUNCTION_BINDING } from '@yoal/contracts';
import type { BindingResolver } from './types.ts';

/**
 * `env.AI` for a function (docs/AI.md §10, Phase N3).
 *
 * Resolution proves the project has an AI gateway attachment and copies the gateway's base URL
 * into the runtime binding. The project's `YOAL_AI_KEY` never enters the rendered capnp config:
 * it arrives via the workload activation env (`fromEnvironment = "YOAL_AI_KEY"`), just like R2.
 */
export const resolveAiBinding: BindingResolver = async ({ core, project }, binding) => {
	if (binding.type !== 'ai') {
		throw new Error(`AI resolver received a "${binding.type}" binding.`);
	}
	return core.ai.providers.aiBindingForProject(project.id, binding.name || AI_FUNCTION_BINDING);
};

export { AI_FUNCTION_BINDING };
