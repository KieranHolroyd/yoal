import prettier from 'eslint-config-prettier';
import path from 'node:path';
import js from '@eslint/js';
import svelte from 'eslint-plugin-svelte';
import { defineConfig, includeIgnoreFile } from 'eslint/config';
import globals from 'globals';
import ts from 'typescript-eslint';

const gitignorePath = path.resolve(import.meta.dirname, '.gitignore');

export default defineConfig(
	includeIgnoreFile(gitignorePath),
	js.configs.recommended,
	ts.configs.recommended,
	svelte.configs.recommended,
	prettier,
	svelte.configs.prettier,
	{
		languageOptions: { globals: { ...globals.browser, ...globals.node } },
		rules: {
			// typescript-eslint strongly recommend that you do not use the no-undef lint rule on TypeScript projects.
			// see: https://typescript-eslint.io/troubleshooting/faqs/eslint/#i-get-errors-from-the-no-undef-rule-about-global-variables-not-being-defined-even-though-there-are-no-typescript-errors
			'no-undef': 'off'
		}
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				projectService: true,
				extraFileExtensions: ['.svelte'],
				parser: ts.parser
			}
		}
	},
	{
		// The browser's own dialogs block the page and cannot be styled or read as Yoal's (D363):
		// ask with `askConfirm` / `confirmLeave` (#lib/confirm.svelte.js) and report with a toast.
		rules: {
			'no-restricted-globals': [
				'error',
				...['confirm', 'alert', 'prompt'].map((name) => ({
					name,
					message: `Use askConfirm or confirmLeave (#lib/confirm.svelte.js) or a toast, not the browser's ${name}().`
				}))
			],
			'no-restricted-properties': [
				'error',
				...['window', 'globalThis', 'self'].flatMap((object) =>
					['confirm', 'alert', 'prompt'].map((property) => ({
						object,
						property,
						message: `Use askConfirm or confirmLeave (#lib/confirm.svelte.js) or a toast, not the browser's ${property}().`
					}))
				)
			]
		}
	}
);
