import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-bun';
import { sveltekit } from '@sveltejs/kit/vite';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

// The platform version is the repository-root VERSION file (semver); it is baked into the build
// so a running process always reports the code it is actually running.
const platformVersion = (() => {
	try {
		return readFileSync(new URL('../../VERSION', import.meta.url), 'utf8').trim();
	} catch {
		return '0.0.0-unknown';
	}
})();

/**
 * Browser-only heavy libraries (`monaco-editor`, `@xterm/*`, `shiki`, `mermaid`) are only ever
 * executed inside client `$effect` / `onMount` hooks, never during SSR. Without this stub, Vite's
 * SSR pass still resolves and bundles ~60+ MiB of Monaco/Shiki/Xterm/Mermaid chunks + source maps
 * into `build/server/chunks/`, slowing builds and bloating every release artifact.
 */
function ssrBrowserOnlyStub(): Plugin {
	const BROWSER_ONLY = /^(?:monaco-editor(?:\/|$)|@xterm\/|shiki(?:\/|$)|mermaid(?:\/|$))/;
	const PREFIX = '\0yoal-ssr-stub:';
	return {
		name: 'yoal-ssr-browser-only-stub',
		enforce: 'pre',
		resolveId(id, _importer, options) {
			if (options?.ssr && BROWSER_ONLY.test(id) && !id.endsWith('.css')) return `${PREFIX}${id}`;
			return null;
		},
		load(id) {
			if (!id.startsWith(PREFIX)) return null;
			return [
				'export default {};',
				'export const editor = {};',
				'export const languages = {};',
				'export const KeyMod = {};',
				'export const KeyCode = {};',
				'export const MarkerSeverity = {};',
				'export const Range = class {};',
				'export const Terminal = class {};',
				'export const FitAddon = class {};',
				'export const WebLinksAddon = class {};',
				'export const createHighlighterCore = () => null;',
				'export const createJavaScriptRegexEngine = () => null;',
			].join('\n');
		}
	};
}

export default defineConfig({
	define: { __YOAL_VERSION__: JSON.stringify(platformVersion) },
	build: {
		sourcemap: false
	},
	environments: {
		ssr: {
			build: {
				minify: true
			}
		}
	},
	plugins: [
		ssrBrowserOnlyStub(),
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: adapter(),
			// Kit's built-in CSRF check runs before hooks and can only be disabled globally; it would
			// block cross-origin OAuth endpoints (token/register) that MCP clients call by design.
			// Replaced by a stricter Origin policy in src/lib/server/csrf.ts, enforced in hooks.
			csrf: { trustedOrigins: ['*'] }
		})
	]
});
