/**
 * Shared ESLint flat config for the repository's TypeScript (D491). `bun run lint` at the root runs
 * it over apps/, packages/ and scripts/.
 *
 * It lives in its own workspace package because the root's TypeScript is 7 (the native compiler,
 * no JS API) and typescript-eslint needs TypeScript 6; this package pins its own.
 *
 * It starts lenient: the recommended rule sets, minus the rules the existing code breaks in bulk.
 * Those are listed under "Baseline" with what it would take to turn each back on. Tighten by
 * fixing a rule's findings and deleting its line, never by reformatting the tree.
 *
 * Formatting is not linted here. apps/control-plane keeps its own Prettier and Svelte setup
 * (`bun run --cwd apps/control-plane lint`); its .svelte files are not covered by this config.
 */
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import ts from 'typescript-eslint';

/**
 * Some files carry `eslint-disable` comments for framework plugins this config does not load:
 * eslint-plugin-svelte in apps/control-plane (enforced by that app's own config) and react-hooks in
 * apps/usage. An unknown rule in a disable comment is an error, so those names are registered here
 * as no-ops. Add a name when one shows up as "Definition for rule '<plugin>/<rule>' was not found".
 */
const noop = { meta: { type: 'problem', schema: false }, create: () => ({}) };
const stubPlugin = (...names) => ({ rules: Object.fromEntries(names.map((name) => [name, noop])) });

export default defineConfig(
	globalIgnores([
		'**/node_modules/',
		'**/dist/',
		'**/build/',
		'**/.svelte-kit/',
		'**/.data*/',
		'**/*.svelte',
		'**/*.generated.*',
		'packages/db/src/migrations.ts',
		// Not product code: experiments, research and sample apps each have their own conventions.
		'spikes/',
		'examples/',
		'research_notes/',
		'reports/',
		'tests/testbed/',
		'crates/',
		'docker/',
		'docs/',
		'apps/control-plane/static/',
	]),
	{
		files: ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'],
		extends: [js.configs.recommended, ts.configs.recommended],
		languageOptions: {
			ecmaVersion: 'latest',
			sourceType: 'module',
			globals: { ...globals.node, ...globals.browser, Bun: 'readonly' },
		},
		// Disable comments for the stubbed plugins below never suppress anything here.
		linterOptions: { reportUnusedDisableDirectives: 'off' },
		plugins: {
			svelte: stubPlugin('prefer-svelte-reactivity', 'no-navigation-without-resolve'),
			'react-hooks': stubPlugin('exhaustive-deps', 'rules-of-hooks'),
		},
		rules: {
			// TypeScript checks undefined names itself (typescript-eslint FAQ).
			'no-undef': 'off',

			// Baseline: rules the existing code breaks, with the finding count when this config landed.
			// Turn one back on by fixing its findings and deleting its line.
			'@typescript-eslint/no-unused-vars': 'off', // 124
			'no-useless-assignment': 'off', // 100
			'@typescript-eslint/no-explicit-any': 'off', // 67
			'no-control-regex': 'off', // 36 (ANSI and protocol parsers match control characters on purpose)
			'prefer-const': 'off', // 30
			'no-empty': 'off', // 21
			'no-useless-escape': 'off', // 20
			'preserve-caught-error': 'off', // 13
			'@typescript-eslint/no-unused-expressions': 'off', // 6
			'no-unused-private-class-members': 'off', // 4
			'@typescript-eslint/no-this-alias': 'off', // 2
			'@typescript-eslint/no-require-imports': 'off', // 2
			'no-irregular-whitespace': 'off', // 1

		},
	},
);
