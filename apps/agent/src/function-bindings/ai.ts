import type { BindingRenderer, RenderedBinding } from './types.ts';
import { capnpText } from '../function-config.ts';
import aiWorkerSource from '../../../../packages/function-bindings/src/ai.js' with { type: 'text' };

/** Helper credential name the AI binding service module is embedded as. */
export const AI_BINDING_FILE = 'binding-ai';

/**
 * `env.AI` from an AI gateway project attachment (docs/AI.md §10, Phase N3).
 *
 * The main Worker gets a service binding to a sibling `Ai` WorkerEntrypoint. The gateway base URL
 * and project-scoped `yoal_ai_` key arrive through workerd's `fromEnvironment` (activation env
 * `YOAL_AI_URL` and `YOAL_AI_KEY`), so no API key is ever written to the capnp config.
 */
export const renderAiBinding: BindingRenderer = (context) => {
	const { binding, index, workload } = context;
	if (binding.type !== 'ai') {
		throw new Error(`AI renderer received binding "${binding.name}" of type "${binding.type}", not "ai".`);
	}
	const spec = workload.function;
	if (!spec) {
		throw new Error(`Cannot render an AI binding for workload ${workload.id}: it has no function spec.`);
	}

	const serviceName = `ai-${index}`;
	const services = [
		[
			`    ( name = ${capnpText(serviceName)},`,
			'      worker = (',
			'        modules = [',
			`          ( name = "ai.js", esModule = embed ${capnpText(AI_BINDING_FILE)} ),`,
			'        ],',
			`        compatibilityDate = ${capnpText(spec.compatibilityDate)},`,
			'        compatibilityFlags = [],',
			'        bindings = [',
			`          ( name = "AI_BASE_URL", text = ${capnpText(binding.baseUrl)} ),`,
			'          ( name = "YOAL_AI_URL", fromEnvironment = "YOAL_AI_URL" ),',
			'          ( name = "YOAL_AI_KEY", fromEnvironment = "YOAL_AI_KEY" ),',
			'        ],',
			'      ) )',
		].join('\n'),
	];

	const rendered: RenderedBinding = {
		files: { [AI_BINDING_FILE]: aiWorkerSource },
		services,
		mainBindings: [
			`        ( name = ${capnpText(binding.name)}, service = ( name = ${capnpText(serviceName)}, entrypoint = "Ai" ) )`,
		],
		requiresDurableStorage: false,
		namespaces: [],
	};
	return rendered;
};
