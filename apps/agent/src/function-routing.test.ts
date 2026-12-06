import { describe, expect, test } from 'bun:test';
import {
	functionAssetsRoot,
	globToRegExp,
} from './function-routing.ts';

describe('run_worker_first globs', () => {
	test('regex-special globs are escaped, so a bundle cannot inject a pattern', () => {
		expect(globToRegExp('/*.json')).toBe('^/.*\\.json$');
		expect(globToRegExp('/a+b')).toBe('^/a\\+b$');
		expect(globToRegExp('/[x](y)$^')).toBe('^/\\[x\\]\\(y\\)\\$\\^$');
		// `**` is one wildcard, not two.
		expect(globToRegExp('/**/x')).toBe('^/.*/x$');
		expect(globToRegExp('/a?b')).toBe('^/a.b$');
	});
});

describe('function route safety', () => {
	test('assets live under the release root and cannot escape it', () => {
		expect(functionAssetsRoot('/data/sites/prj_app', 'public')).toBe('/data/sites/prj_app/public');
		expect(functionAssetsRoot('/data/sites/prj_app', 'app/assets')).toBe('/data/sites/prj_app/app/assets');
		// `.` and `a/./b` stay inside the release; only `..` escapes.
		expect(functionAssetsRoot('/data/sites/prj_app', '.')).toBe('/data/sites/prj_app');
		expect(functionAssetsRoot('/data/sites/prj_app', 'a/./b')).toBe('/data/sites/prj_app/a/b');
		expect(() => functionAssetsRoot('/data/sites/prj_app', '../secrets')).toThrow(/Invalid function assets/);
		expect(() => functionAssetsRoot('/data/sites/prj_app', 'a/../../secrets')).toThrow(/Invalid function assets/);
		expect(() => functionAssetsRoot('/data/sites/prj_app', '/etc')).toThrow(/Invalid function assets/);
	});
});
