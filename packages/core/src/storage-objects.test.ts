import { describe, expect, test } from 'bun:test';
import { shareDownloadHeaders } from './storage-objects.ts';

describe('share link download headers', () => {
	test('never let an uploaded document render on the platform origin', () => {
		const headers = shareDownloadHeaders(
			'pages/évil "x".html',
			new Headers({
				'content-type': 'text/html; charset=utf-8',
				'content-length': '42',
				etag: '"abc"',
				'set-cookie': 'a=b',
				'access-control-allow-origin': '*',
			}),
		);
		expect(headers.get('content-disposition')).toBe(
			`attachment; filename="_vil _x_.html"; filename*=UTF-8''${encodeURIComponent('évil "x".html')}`,
		);
		expect(headers.get('content-security-policy')).toBe("sandbox; default-src 'none'; frame-ancestors 'none'");
		expect(headers.get('x-content-type-options')).toBe('nosniff');
		expect(headers.get('content-length')).toBe('42');
		expect(headers.get('etag')).toBe('"abc"');
		expect(headers.get('set-cookie')).toBeNull();
		expect(headers.get('access-control-allow-origin')).toBeNull();
	});
});
