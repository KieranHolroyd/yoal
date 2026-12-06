import { describe, expect, test } from 'bun:test';
import { renderErrorPage, type ErrorPageKind } from './index.ts';

const KINDS: ErrorPageKind[] = ['no-site', 'unknown-host', 'not-found', 'unavailable', 'error', 'awaiting-deploy'];

/** Every `{...}` Caddy would treat as a placeholder. */
function placeholders(body: string): string[] {
	return [...body.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]!).filter((key) => /^[a-z]+\.[\w.]+$/.test(key));
}

describe('error pages', () => {
	test('only use error placeholders, never the request host', () => {
		for (const kind of KINDS) {
			for (const key of placeholders(renderErrorPage(kind))) expect(key).toMatch(/^http\.error\.(?:status_code|id)$/);
			expect(renderErrorPage(kind)).not.toContain('{http.request');
		}
		expect(placeholders(renderErrorPage('no-site'))).toEqual([]);
	});
});
