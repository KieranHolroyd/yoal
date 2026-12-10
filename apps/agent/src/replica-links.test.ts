import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseReplicaLink } from '@yoal/contracts';
import { certificateNodeIds, type NodeTrustMaterial } from './endpoints.ts';
import { ReplicaLinkForwarder } from './replica-links.ts';

const REPLICA = 'db_dbr_0123456789abcdef0123456789abcdef';
const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const close of closers.splice(0)) await close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway install CA issuing node leaves with the `yoal://node/<id>` URI SAN (H24). */
function installCa(dir: string) {
	const caKey = join(dir, 'ca.key');
	const caCert = join(dir, 'ca.crt');
	const run = (args: string[]) => {
		const res = Bun.spawnSync({ cmd: ['openssl', ...args], stdout: 'pipe', stderr: 'pipe' });
		if (res.exitCode !== 0) throw new Error(`openssl ${args.join(' ')}: ${res.stderr.toString()}`);
	};
	run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', caKey]);
	run(['req', '-x509', '-new', '-key', caKey, '-days', '1', '-subj', '/CN=yoal-test-ca', '-out', caCert]);
	return async (nodeId: string): Promise<NodeTrustMaterial> => {
		const key = join(dir, `${nodeId}.key`);
		const csr = join(dir, `${nodeId}.csr`);
		const cert = join(dir, `${nodeId}.crt`);
		const ext = join(dir, `${nodeId}.ext`);
		writeFileSync(ext, `subjectAltName=URI:yoal://node/${nodeId},IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n`);
		run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', key]);
		run(['req', '-new', '-key', key, '-subj', `/CN=${nodeId}`, '-out', csr]);
		run(['x509', '-req', '-in', csr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-days', '1', '-extfile', ext, '-out', cert]);
		return {
			keyPem: await Bun.file(key).text(),
			certPem: await Bun.file(cert).text(),
			caBundlePem: await Bun.file(caCert).text(),
			revokedSerials: new Set<string>(),
			generation: 1,
		};
	};
}

/** An install-CA provider listener, as the primary's node runs it: echoes after checking the client. */
async function installCaPrimary(trust: NodeTrustMaterial, allowed: string[]): Promise<{ port: number; refused: string[] }> {
	const refused: string[] = [];
	const server: TlsServer = createTlsServer(
		{ key: trust.keyPem, cert: trust.certPem, ca: trust.caBundlePem, requestCert: true, rejectUnauthorized: false },
		(socket: TLSSocket) => {
			const ids = certificateNodeIds(socket.getPeerCertificate());
			if (!socket.authorized || !ids.some((id) => allowed.includes(id))) {
				refused.push(socket.authorized ? `not allowed: ${ids.join(',')}` : String(socket.authorizationError));
				socket.destroy();
				return;
			}
			socket.pipe(socket);
		},
	);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	return { port: (server.address() as AddressInfo).port, refused };
}

function roundTrip(path: string, text: string): Promise<string> {
	return new Promise((resolve) => {
		const socket: Socket = connect(path, () => socket.write(text));
		let data = '';
		socket.on('data', (chunk) => {
			data += chunk.toString();
			if (data.length >= text.length) {
				socket.destroy();
				resolve(data);
			}
		});
		socket.on('close', () => resolve(data));
		// A refused link closes the socket, sometimes before the write: that is an empty answer.
		socket.on('error', () => resolve(data));
	});
}

describe('replica links to an install-CA primary (C7, H24)', () => {
	test('a link marked install-ca dials with the CA leaf and verifies the primary names its node; a pin would be refused', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-replica-links-'));
		dirs.push(dir);
		const issue = installCa(dir);
		const primaryTrust = await issue('nod_primary');
		const replicaTrust = await issue('nod_replica');
		const primary = await installCaPrimary(primaryTrust, ['nod_replica']);

		const forwarder = new ReplicaLinkForwarder({ root: join(dir, 'links'), certificate: { certPem: replicaTrust.certPem, keyPem: replicaTrust.keyPem } });
		closers.push(() => forwarder.close());
		const link = (trust?: 'install-ca', nodeId = 'nod_primary'): DatabaseReplicaLink => ({
			workloadId: REPLICA,
			databaseId: 'db_0123456789abcdef0123456789abcdef',
			upstream: {
				kind: 'remote',
				nodeId,
				address: '127.0.0.1',
				port: primary.port,
				// The identity pin the control plane sends: not what an install-CA listener presents.
				tlsFingerprint: 'ab'.repeat(32),
				...(trust ? { trust } : {}),
			},
		});

		await forwarder.converge([link('install-ca')], { trust: replicaTrust });
		expect(await roundTrip(forwarder.socketPath(REPLICA), 'wal')).toBe('wal');

		// A primary certificate that does not name the expected node is refused by the link.
		await forwarder.converge([link('install-ca', 'nod_other')], { trust: replicaTrust });
		expect(await roundTrip(forwarder.socketPath(REPLICA), 'wal')).toBe('');

		// The pinned dial against the same listener fails, as it did on the lab before the fix.
		await forwarder.converge([link()], { trust: replicaTrust });
		expect(await roundTrip(forwarder.socketPath(REPLICA), 'wal')).toBe('');

		// Without CA material the install-ca link fails closed.
		await forwarder.converge([link('install-ca')], { trust: null });
		expect(await roundTrip(forwarder.socketPath(REPLICA), 'wal')).toBe('');
	});
});
