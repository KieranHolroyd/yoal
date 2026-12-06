import { describe, expect, test } from 'bun:test';
import {
	renderExport,
	toYaml,
	type ConfigExportDocument,
} from './config-export.ts';

const doc: ConfigExportDocument = {
	apiVersion: 'yoal.export/v1',
	exportedAt: '2026-11-09T10:00:00.000Z',
	platform: { url: 'https://control.example.com', contentDomain: 'example.dev', version: '1.2.3' },
	org: { id: 'org_1', name: 'Acme', slug: 'acme' },
	projectFilter: null,
	projects: [
		{
			slug: 'shop-api',
			workload: { command: ['bun', 'run', 'start'], port: 3000, env: { LOG_LEVEL: 'info', 'MIXED: key': 'a # b' }, secrets: [] },
			environments: [{ slug: 'production', access: 'public' }],
			attachments: { databases: [], storage: [] },
			placementSpec: null,
		},
	],
	secrets: [{ name: 'STRIPE_KEY' }],
	iam: { roles: [], bindings: [{ role: 'owner', yes: true }] },
	skipped: [{ section: 'pipelines', code: 'feature_disabled', reason: 'off' }],
};

describe('toYaml', () => {
	test('round-trips JSON data through a YAML parser', () => {
		const tricky = {
			strings: ['true', 'no', 'null', '~', '3000', '0x1f', '', ' padded ', 'line\nbreak', 'quote "x"', "it's", '- dash', '#hash', 'a: b', '@scope/pkg', 'plain-value'],
			numbers: [0, -1, 1.5, 1e21],
			booleans: [true, false],
			nothing: null,
			nested: [[1, [2]], [], {}, { a: { b: [{ c: 1, d: [] }] } }],
			'key with spaces': 1,
			'1numeric': 'x',
			skipped: undefined,
		};
		const parsed = Bun.YAML.parse(toYaml(tricky));
		expect(parsed).toEqual(JSON.parse(JSON.stringify(tricky)));
	});

	test('renders the whole export as YAML a parser reads back', () => {
		const text = renderExport(doc, 'yaml');
		expect(text.startsWith('# Yoal config export')).toBe(true);
		expect(Bun.YAML.parse(text)).toEqual(JSON.parse(JSON.stringify(doc)));
	});
});
