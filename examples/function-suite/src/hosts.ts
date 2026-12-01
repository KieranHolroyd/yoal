/**
 * A loopback, private or link-local IP literal. Function egress denies these, so on an install
 * whose control plane has one (a LAN or CI node), `SENTRY_DSN` points where the function cannot
 * reach: app errors are a known limitation there, not a failure.
 */
export function isPrivateHost(host: string): boolean {
	const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
	if (bare === 'localhost' || bare === '::1' || /^f[cd]|^fe[89ab]/.test(bare)) return true;
	const octets = bare.split('.').map(Number);
	if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
	const [a, b] = octets as [number, number, number, number];
	return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}
