import { ASSISTANT_CLOUD_SHELL_TOOL } from '@yoal/contracts';

/** The assistant-only tool that drives the dashboard tour (not an MCP tool). */
export const GUIDE_TOOL = 'guide_user';

/** The assistant-only tool that loads deferred tool schemas on demand (not an MCP tool). */
export const SEARCH_TOOL = 'search_tools';

/**
 * The assistant-only tool that runs one confirmed command in the person's own cloud shell (D237).
 * Never an MCP tool.
 */
export const CLOUD_SHELL_TOOL = ASSISTANT_CLOUD_SHELL_TOOL;

/**
 * Flow run tools (D465, ./flow-tools.ts): explain a durable multi-step change, list them, and
 * cancel one (confirmed). MCP clients use `get_task` / `cancel_task` for the same runs.
 */
export const GET_FLOW_RUN_TOOL = 'get_flow_run';
export const LIST_FLOW_RUNS_TOOL = 'list_flow_runs';
export const CANCEL_FLOW_TOOL = 'cancel_flow';

/** Tools the assistant has that MCP clients never get; MCP has no shell (D127, D237). */
export const ASSISTANT_ONLY_TOOLS: ReadonlySet<string> = new Set([
	GUIDE_TOOL,
	SEARCH_TOOL,
	CLOUD_SHELL_TOOL,
	GET_FLOW_RUN_TOOL,
	LIST_FLOW_RUNS_TOOL,
	CANCEL_FLOW_TOOL
]);
