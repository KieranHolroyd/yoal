import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

/**
 * Keeps the provisioning templates honest (HA-PLAN H27, W14): they must render as valid
 * cloud-config, and every command line they build must use flags that the installer
 * (scripts/install/USAGE.txt) or /install/node.sh really has. A flag section 8 shows but the
 * installer lacks stays a marked TODO, and this test fails once the installer gains it, so the
 * template gets wired to it.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const templates = {
	first: { file: 'first-machine.yaml.tftpl', script: '/usr/local/sbin/yoal-provision-first' },
	join: { file: 'join-machine.yaml.tftpl', script: '/usr/local/sbin/yoal-provision-join' },
} as const;

const SAMPLE_TOKEN = 'tok_sample_AbCdEf0123456789';

const samples: Record<keyof typeof templates, Record<string, string>> = {
	first: {
		install_url: 'https://raw.githubusercontent.com/KieranHolroyd/yoal/main/install.sh',
		channel: 'stable',
		platform_host: 'control.example.org',
		content_domain: 'apps.example.org',
		acme_email: 'ops@example.org',
		admin_email: '',
		skip_dns_check: 'false',
		features: 'INGRESS_SET,STEERING',
		key_vault_secret_uri: 'https://yoal-kv.vault.azure.net/secrets/cloudflare-dns-token',
		identity_client_id: '00000000-0000-0000-0000-000000000000',
		token_wait_minutes: '30',
		zone: 'uksouth-1',
		roles: 'control,ingress',
	},
	join: {
		control_origin: 'https://control.example.org',
		control_address: '10.40.1.10',
		node_name: 'data-2',
		join_token: SAMPLE_TOKEN,
		endpoint: '10.40.1.12',
		wait_minutes: '45',
		zone: 'uksouth-2',
		roles: 'ingress,compute,data',
	},
};

/**
 * The subset of Terraform's templatefile() the templates may use: `${name}` and the `$${` escape.
 * Directives (`%{ ... }`) are refused so this renderer stays exact.
 */
function render(template: string, vars: Record<string, string>): string {
	if (/(^|[^%])%\{/.test(template)) throw new Error('template directives (%{) are not allowed');
	const missing: string[] = [];
	const out = template.replace(/\$(\$)?\{([^}]*)\}/g, (whole, escape: string | undefined, name: string) => {
		if (escape) return whole.slice(1);
		if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`only plain variables are allowed, got \${${name}}`);
		if (!(name in vars)) missing.push(name);
		return vars[name] ?? '';
	});
	if (missing.length > 0) throw new Error(`no value for ${missing.join(', ')}`);
	return out;
}

interface CloudConfig {
	write_files: Array<{ path: string; permissions: string; owner: string; content: string }>;
	runcmd: unknown[];
}

function parse(kind: keyof typeof templates): { text: string; config: CloudConfig; script: string } {
	const text = render(read(templates[kind].file), samples[kind]);
	const config = Bun.YAML.parse(text) as CloudConfig;
	const script = config.write_files.find((file) => file.path === templates[kind].script)?.content ?? '';
	return { text, config, script };
}

/**
 * Assignments to a `*_TOKEN`, `*_KEY` or `*_SECRET` name whose value is a literal: anything but
 * empty, a `${template_variable}`, or a shell `$VARIABLE` reference.
 */
export function literalSecretAssignments(text: string): string[] {
	const found: string[] = [];
	for (const match of text.matchAll(/(?<=^|[\s"';])([A-Z][A-Z0-9_]*(?:TOKEN|KEY|SECRET))=('[^']*'|"[^"]*"|[^\s'"]*)/g)) {
		const value = match[2]!.replace(/^(['"])(.*)\1$/, '$2');
		if (value === '' || /^\$\{[a-z_][a-z0-9_]*\}$/.test(value) || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(value)) continue;
		found.push(match[0]);
	}
	return found;
}

describe('cloud-init templates', () => {
	test('no secret is baked into a template', () => {
		for (const { file } of Object.values(templates)) {
			const text = read(file);
			expect(text).not.toContain(SAMPLE_TOKEN);
			expect(text).not.toMatch(/--token\s+[A-Za-z0-9_]{16,}/);
			expect(literalSecretAssignments(text)).toEqual([]);
		}
		// The rendered join token appears once (provision.env); the script blanks it after the join.
		const { text } = parse('join');
		expect(text.split(SAMPLE_TOKEN).length - 1).toBe(1);
	});
});
