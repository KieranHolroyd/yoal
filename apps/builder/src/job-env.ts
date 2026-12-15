import type { BuildJob } from '@yoal/contracts';

/**
 * Variables the control plane may add to a git build (D393). Only names on this list pass, and
 * only with plain values: they carry metadata (secret *names* for a function bundle), never a
 * secret value, and nothing that could steer the shell or the sandbox (`PATH`, `HOME`, `LD_*`).
 */
const ALLOWED: Record<string, RegExp> = {
	/** Comma-separated project secret names `yoal functions bundle` binds, like `yoal deploy`. */
	YOAL_PROJECT_SECRETS: /^[A-Z0-9_,]{0,8192}$/,
};

export function jobBuildEnv(job: Pick<BuildJob, 'env'>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(job.env ?? {})) {
		const pattern = ALLOWED[name];
		if (pattern && typeof value === 'string' && pattern.test(value)) env[name] = value;
	}
	return env;
}
