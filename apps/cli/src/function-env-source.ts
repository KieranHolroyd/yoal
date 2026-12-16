/**
 * Bun macro: runs at build time (`bun build`, and when Bun transpiles `function-init.ts` for tests
 * or `bun run`). It inlines the function binding declarations from
 * `packages/function-bindings/types/env.d.ts`, so `yoal function init` and `yoal function types`
 * write the same `Yoal` namespace the platform type-checks, without the user installing a package.
 */
import { readFileSync } from 'node:fs';

export function functionEnvTypes(): string {
	return readFileSync(new URL('../../../packages/function-bindings/types/env.d.ts', import.meta.url), 'utf8');
}
