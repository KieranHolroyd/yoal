import { describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NetworkManager } from './network.ts';

describe('NetworkManager forward CIDRs', () => {
	test('drops out-of-range octets and prefixes before they reach the firewall', async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-network-'));
		const argvs: string[][] = [];
		const runner = async (argv: string[]) => {
			argvs.push(argv);
			// No ufw or firewalld: the dedicated nftables path runs and writes the machine NAT table.
			if (argv[0] === 'ufw' || argv[0] === 'firewall-cmd') return { code: 1, stdout: '', stderr: '' };
			return { code: 0, stdout: '', stderr: '' };
		};
		const manager = new NetworkManager({
			paths: { configPath: join(dir, 'yoal.nft'), nftPath: 'nft', ufwPath: 'ufw', firewallCmdPath: 'firewall-cmd' },
			runner,
		});
		try {
			await manager.apply({ forwardCidrs: ['999.1.1.1/99', '10.1.0.0/16', '10.2.0.0/33', '10.3.0.256/24'] });
			const natRules = await fs.readFile(join(dir, 'yoal-k8s.nft'), 'utf8');
			expect(natRules).toContain('ip saddr 10.1.0.0/16 ip daddr 10.1.0.0/16');
			expect(natRules).not.toContain('999.1.1.1');
			expect(natRules).not.toContain('10.2.0.0/33');
			expect(natRules).not.toContain('10.3.0.256');
			const ruleset = await fs.readFile(join(dir, 'yoal.nft'), 'utf8');
			expect(ruleset).not.toContain('999.1.1.1');
			expect(ruleset).toContain('ip daddr 10.1.0.0/16 accept');
			expect(argvs.some((argv) => argv.includes('-c'))).toBe(true);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test('a fully invalid forward list removes the machine NAT table instead of failing', async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-network-'));
		const runner = async () => ({ code: 0, stdout: '', stderr: '' });
		const manager = new NetworkManager({
			paths: { configPath: join(dir, 'yoal.nft'), nftPath: 'nft' },
			runner,
		});
		try {
			await manager.apply({ forwardCidrs: ['999.1.1.1/99'] });
			await expect(fs.access(join(dir, 'yoal-k8s.nft'))).rejects.toThrow();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test('renders AI egress guard dropping container-initiated traffic on yoal-ai0 and allows AI provider ports on overlay', async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-network-ai-'));
		const argvs: string[][] = [];
		const runner = async (argv: string[]) => {
			argvs.push(argv);
			if (argv[0] === 'ufw' || argv[0] === 'firewall-cmd') return { code: 1, stdout: '', stderr: '' };
			return { code: 0, stdout: '', stderr: '' };
		};
		const manager = new NetworkManager({
			paths: { configPath: join(dir, 'yoal.nft'), nftPath: 'nft', ufwPath: 'ufw', firewallCmdPath: 'firewall-cmd' },
			runner,
		});
		try {
			await manager.applyAiEgressGuard();
			const rules = await fs.readFile(join(dir, 'yoal-ai-egress.nft'), 'utf8');
			expect(rules).toContain('table inet yoal-ai-egress');
			expect(rules).toContain('iifname "yoal-ai0" ct state established,related accept');
			expect(rules).toContain('iifname "yoal-ai0" drop');
			expect(argvs.some((argv) => argv[0] === 'nft' && argv.includes('-c'))).toBe(true);

			const overlay = manager.renderNftables();
			expect(overlay).toContain('tcp dport 14800-14999 accept');
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
