/**
 * mTLS member-to-member RPC listener, `MemberPeerTransport`, and autonomous consumer primary
 * discovery (docs/HA-PLANES.md H31, W11-SPEC §5–§6).
 *
 * Uses `node:tls` directly (identical to `ServiceForwarder`) so Bun exposes the real `TLSSocket`
 * peer certificate on both server and client. Every call authenticates both ends against the
 * install CA (`nodeTrust.caBundlePem`), verifies the peer's `URI:yoal://node/<nodeId>` SAN, and
 * rejects revoked serials.
 *
 * Listener routes (HTTP/1.1 over TLS 1.3 on `<overlayAddress>:25100`):
 * - `GET  /member/:dbId/role`         → live `DatabaseMemberProbe` (role, generation, epoch, lsn, readOnly)
 * - `POST /member/:dbId/keepalive`    → records primary/peer keep-alive timestamp
 * - `POST /member/:dbId/fence-notice` → delivers primary's `FenceNotice` to replica candidate
 */
import { createServer as createTlsServer, connect as connectTls, type Server as TlsServer, type TLSSocket } from 'node:tls';
import {
	databaseMemberProbeSchema,
	fenceNoticeSchema,
	nodeCertificateUri,
	selectConsumerTarget,
	MEMBER_RPC_DEFAULT_PORT,
	type ConsumerMemberAnswer,
	type DatabaseMemberProbe,
	type DatabaseMembersDesired,
	type FenceNotice,
} from '@yoal/contracts';
import { normalizeSerial, type NodeTrustMaterial } from './endpoints.ts';
import type { MemberPeerTransport, MemberPeerView } from './database-member.ts';
import type { DataplaneConsumerDiscoveryEntry } from './dataplane.ts';

const PEER_RPC_TIMEOUT_MS = 1_800;
const MAX_REQUEST_BYTES = 16_384;

function extractNodeIdFromSan(subjectAltName: string | undefined): string | null {
	if (!subjectAltName) return null;
	for (const part of subjectAltName.split(',')) {
		const trimmed = part.trim();
		if (trimmed.startsWith('URI:yoal://node/')) {
			const id = trimmed.slice('URI:yoal://node/'.length).trim();
			if (/^[A-Za-z0-9_-]{1,100}$/.test(id)) return id;
		}
	}
	return null;
}

function writeJsonResponse(socket: TLSSocket, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	const reason = status === 200 ? 'OK' : status === 400 ? 'Bad Request' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : status === 405 ? 'Method Not Allowed' : 'Error';
	const head =
		`HTTP/1.1 ${status} ${reason}\r\n` +
		`Content-Type: application/json\r\n` +
		`Cache-Control: no-store\r\n` +
		`Content-Length: ${Buffer.byteLength(body)}\r\n` +
		`Connection: close\r\n\r\n`;
	socket.end(head + body);
}

function readHttpRequest(socket: TLSSocket): Promise<{ method: string; path: string; body: string }> {
	return new Promise((resolve, reject) => {
		let buf = Buffer.alloc(0);
		let headerEnd = -1;
		let contentLength = 0;

		const timer = setTimeout(() => {
			reject(new Error('request timeout'));
			socket.destroy();
		}, PEER_RPC_TIMEOUT_MS);

		const cleanup = () => {
			clearTimeout(timer);
			socket.off('data', onData);
			socket.off('error', onError);
			socket.off('end', onEnd);
		};

		const onError = (err: Error) => {
			cleanup();
			reject(err);
		};

		const onEnd = () => {
			cleanup();
			reject(new Error('unexpected EOF'));
		};

		const onData = (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			if (buf.length > MAX_REQUEST_BYTES) {
				cleanup();
				reject(new Error('request too large'));
				socket.destroy();
				return;
			}
			if (headerEnd < 0) {
				headerEnd = buf.indexOf('\r\n\r\n');
				if (headerEnd >= 0) {
					const headerText = buf.subarray(0, headerEnd).toString('utf8');
					const clMatch = /^content-length:\s*(\d+)/im.exec(headerText);
					contentLength = clMatch ? Number(clMatch[1]) : 0;
				}
			}
			if (headerEnd >= 0) {
				const bodyStart = headerEnd + 4;
				if (buf.length >= bodyStart + contentLength) {
					cleanup();
					const headerText = buf.subarray(0, headerEnd).toString('utf8');
					const firstLine = headerText.split('\r\n')[0] ?? '';
					const [method = '', rawTarget = '/'] = firstLine.split(' ');
					const path = rawTarget.split('?')[0] ?? '/';
					const body = buf.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
					resolve({ method: method.toUpperCase(), path, body });
				}
			}
		};

		socket.on('data', onData);
		socket.once('error', onError);
		socket.once('end', onEnd);
	});
}

export interface MemberRpcHandlers {
	getRole(databaseId: string): Promise<DatabaseMemberProbe | null>;
	onKeepAlive(databaseId: string, peerNodeId: string): void;
	onFenceNotice(databaseId: string, peerNodeId: string, notice: FenceNotice): void;
}

export class MemberRpcServer {
	private server: TlsServer | null = null;
	private boundAddress: string | null = null;
	private boundPort = 0;
	private trustGen = -1;
	private trust: NodeTrustMaterial | null = null;
	private readonly log: (level: 'info' | 'warn', message: string) => void;

	constructor(
		private readonly nodeId: string,
		private readonly handlers: MemberRpcHandlers,
		log?: (level: 'info' | 'warn', message: string) => void,
	) {
		this.log = log ?? (() => undefined);
	}

	get listening(): boolean {
		return this.server !== null && this.boundPort > 0;
	}

	get port(): number {
		return this.boundPort;
	}

	async reconfigure(address: string | null, port: number, trust: NodeTrustMaterial | null): Promise<void> {
		if (!address || !trust) {
			await this.close();
			return;
		}
		if (
			this.server &&
			this.boundAddress === address &&
			this.boundPort === port &&
			this.trustGen === trust.generation
		) {
			this.trust = trust;
			return;
		}
		await this.close();
		this.trust = trust;
		const server = createTlsServer(
			{
				key: trust.keyPem,
				cert: trust.certPem,
				ca: trust.caBundlePem,
				requestCert: true,
				rejectUnauthorized: true,
				minVersion: 'TLSv1.3',
			},
			(socket) => {
				void this.handle(socket);
			},
		);
		server.on('tlsClientError', () => undefined);

		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => reject(error);
			server.once('error', onError);
			server.listen(port, address, () => {
				server.off('error', onError);
				const addr = server.address();
				this.boundAddress = address;
				this.boundPort = typeof addr === 'object' && addr ? addr.port : port;
				this.trustGen = trust.generation;
				this.server = server;
				this.log('info', `Member mTLS RPC listening on https://${address}:${this.boundPort}`);
				resolve();
			});
		});
	}

	async close(): Promise<void> {
		const existing = this.server;
		this.server = null;
		this.boundAddress = null;
		this.boundPort = 0;
		this.trustGen = -1;
		if (!existing) return;
		await new Promise<void>((resolve) => existing.close(() => resolve()));
	}

	private async handle(socket: TLSSocket): Promise<void> {
		try {
			const cert = socket.getPeerCertificate();
			if (!socket.authorized || !cert || !cert.subjectaltname) {
				writeJsonResponse(socket, 403, { error: 'missing_peer_cert' });
				return;
			}
			const serial = cert.serialNumber ? normalizeSerial(cert.serialNumber) : '';
			if (this.trust?.revokedSerials.has(serial)) {
				writeJsonResponse(socket, 403, { error: 'cert_revoked' });
				return;
			}
			const peerNodeId = extractNodeIdFromSan(cert.subjectaltname);
			if (!peerNodeId) {
				writeJsonResponse(socket, 403, { error: 'invalid_node_san' });
				return;
			}

			const { method, path, body } = await readHttpRequest(socket);
			const match = /^\/member\/([A-Za-z0-9_]{1,64})\/(role|keepalive|fence-notice)$/.exec(path);
			if (!match) {
				writeJsonResponse(socket, 404, { error: 'not_found' });
				return;
			}
			const databaseId = match[1]!;
			const action = match[2]!;

			if (action === 'role' && method === 'GET') {
				const probe = await this.handlers.getRole(databaseId);
				if (!probe) {
					writeJsonResponse(socket, 404, { error: 'unknown_database' });
					return;
				}
				writeJsonResponse(socket, 200, probe);
				return;
			}

			if (action === 'keepalive' && method === 'POST') {
				this.handlers.onKeepAlive(databaseId, peerNodeId);
				writeJsonResponse(socket, 200, { ok: true, nodeId: this.nodeId, observedAt: new Date().toISOString() });
				return;
			}

			if (action === 'fence-notice' && method === 'POST') {
				const parsed = fenceNoticeSchema.safeParse(JSON.parse(body));
				if (!parsed.success) {
					writeJsonResponse(socket, 400, { error: 'invalid_notice' });
					return;
				}
				if (parsed.data.from !== peerNodeId) {
					writeJsonResponse(socket, 403, { error: 'forged_sender' });
					return;
				}
				this.handlers.onFenceNotice(databaseId, peerNodeId, parsed.data);
				writeJsonResponse(socket, 200, { ok: true });
				return;
			}

			writeJsonResponse(socket, 405, { error: 'method_not_allowed' });
		} catch (error) {
			if (!socket.destroyed) {
				writeJsonResponse(socket, 500, { error: error instanceof Error ? error.message : String(error) });
			}
		}
	}
}

/** Issue one mTLS JSON request over `node:tls`, verifying install-CA chain, URI SAN & revocation. */
export function mtlsMemberRequest<T = unknown>(options: {
	host: string;
	port: number;
	expectedNodeId: string;
	method: 'GET' | 'POST';
	path: string;
	body?: unknown;
	trust: NodeTrustMaterial;
	timeoutMs?: number;
}): Promise<{ status: number; data: T | null }> {
	const { host, port, expectedNodeId, method, path, body, trust, timeoutMs = PEER_RPC_TIMEOUT_MS } = options;
	const expectedUri = `URI:${nodeCertificateUri(expectedNodeId)}`;
	const payload = body !== undefined ? JSON.stringify(body) : '';

	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (err: Error | null, res?: { status: number; data: T | null }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) reject(err);
			else resolve(res!);
		};

		const socket = connectTls(
			{
				host,
				port,
				key: trust.keyPem,
				cert: trust.certPem,
				ca: trust.caBundlePem,
				rejectUnauthorized: true,
				minVersion: 'TLSv1.3',
				checkServerIdentity: (_hostname, cert) => {
					const sans = (cert.subjectaltname ?? '').split(',').map((s) => s.trim());
					if (!sans.includes(expectedUri)) {
						return new Error(`Peer SAN does not include ${expectedUri}`);
					}
					return undefined;
				},
			},
			() => {
				const peerCert = socket.getPeerCertificate();
				const serial = peerCert?.serialNumber ? normalizeSerial(peerCert.serialNumber) : '';
				if (trust.revokedSerials.has(serial)) {
					socket.destroy();
					finish(new Error(`Peer certificate ${serial} is revoked`));
					return;
				}
				const req =
					`${method} ${path} HTTP/1.1\r\n` +
					`Host: ${host}:${port}\r\n` +
					`Accept: application/json\r\n` +
					(payload
						? `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n`
						: `Content-Length: 0\r\n`) +
					`Connection: close\r\n\r\n` +
					payload;
				socket.write(req);
			},
		);

		const timer = setTimeout(() => {
			socket.destroy();
			finish(new Error(`mTLS member RPC timeout (${timeoutMs}ms)`));
		}, timeoutMs);

		const chunks: Buffer[] = [];
		socket.on('data', (chunk: Buffer) => chunks.push(chunk));
		socket.once('error', (error: Error) => finish(error));
		socket.once('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8');
			const sep = raw.indexOf('\r\n\r\n');
			if (sep < 0) {
				finish(new Error('Malformed HTTP response from peer'));
				return;
			}
			const firstLine = raw.slice(0, raw.indexOf('\r\n'));
			const status = Number(firstLine.split(' ')[1] ?? 0);
			const text = raw.slice(sep + 4);
			let data: T | null = null;
			if (text) {
				try {
					data = JSON.parse(text) as T;
				} catch {
					data = null;
				}
			}
			finish(null, { status, data });
		});
	});
}

/**
 * Production `MemberPeerTransport` backed by mTLS member RPCs (HA-PLANES H31, W11-SPEC §5).
 */
export class MtlsMemberPeerTransport implements MemberPeerTransport {
	private desiredByDb = new Map<string, DatabaseMembersDesired>();
	private trust: NodeTrustMaterial | null = null;
	private rpcPort = MEMBER_RPC_DEFAULT_PORT;
	/** Monotonic timestamp (`performance.now()`) of the last confirmed primary keep-alive per DB. */
	private readonly lastPrimaryAnswer = new Map<string, number>();

	constructor(
		private readonly nodeId: string,
		private readonly now: () => number = () => performance.now(),
	) {}

	get ready(): boolean {
		return this.trust !== null;
	}

	update(
		desired: readonly DatabaseMembersDesired[],
		trust: NodeTrustMaterial | null,
		rpcPort = MEMBER_RPC_DEFAULT_PORT,
	): void {
		this.desiredByDb = new Map(desired.map((entry) => [entry.databaseId, entry]));
		this.trust = trust;
		this.rpcPort = rpcPort;
	}

	recordKeepAlive(databaseId: string, peerNodeId: string): void {
		const desired = this.desiredByDb.get(databaseId);
		const primary = desired?.members.find((m) => m.role === 'primary');
		if (!primary || primary.nodeId === peerNodeId) {
			this.lastPrimaryAnswer.set(databaseId, this.now());
		}
	}

	async peers(databaseId: string): Promise<MemberPeerView[]> {
		const desired = this.desiredByDb.get(databaseId);
		if (!desired || !this.trust) return [];
		const others = desired.members.filter((m) => m.nodeId !== this.nodeId);
		return Promise.all(
			others.map(async (member): Promise<MemberPeerView> => {
				if (!member.address) return { nodeId: member.nodeId, reachable: false };
				try {
					const res = await mtlsMemberRequest({
						host: member.address,
						port: this.rpcPort,
						expectedNodeId: member.nodeId,
						method: 'GET',
						path: `/member/${encodeURIComponent(databaseId)}/role`,
						trust: this.trust!,
					});
					return { nodeId: member.nodeId, reachable: res.status === 200 };
				} catch {
					return { nodeId: member.nodeId, reachable: false };
				}
			}),
		);
	}

	async sendFenceNotice(databaseId: string, peerNodeId: string, notice: FenceNotice): Promise<boolean> {
		const desired = this.desiredByDb.get(databaseId);
		const member = desired?.members.find((m) => m.nodeId === peerNodeId);
		if (!member?.address || !this.trust) return false;
		try {
			const res = await mtlsMemberRequest({
				host: member.address,
				port: this.rpcPort,
				expectedNodeId: member.nodeId,
				method: 'POST',
				path: `/member/${encodeURIComponent(databaseId)}/fence-notice`,
				body: notice,
				trust: this.trust,
				timeoutMs: 1_500,
			});
			return res.status === 200;
		} catch {
			return false;
		}
	}

	async keepAlive(databaseId: string, primaryNodeId: string | null): Promise<{ everyPeerAnswered: boolean }> {
		const desired = this.desiredByDb.get(databaseId);
		if (!desired || !this.trust) return { everyPeerAnswered: false };
		const others = desired.members.filter((m) => m.nodeId !== this.nodeId);
		if (others.length === 0) return { everyPeerAnswered: true };

		// Replica pinging primary
		if (primaryNodeId && primaryNodeId !== this.nodeId) {
			const primary = others.find((m) => m.nodeId === primaryNodeId);
			if (!primary?.address) return { everyPeerAnswered: false };
			try {
				const res = await mtlsMemberRequest({
					host: primary.address,
					port: this.rpcPort,
					expectedNodeId: primary.nodeId,
					method: 'POST',
					path: `/member/${encodeURIComponent(databaseId)}/keepalive`,
					body: { from: this.nodeId },
					trust: this.trust,
				});
				if (res.status === 200) {
					this.lastPrimaryAnswer.set(databaseId, this.now());
					return { everyPeerAnswered: true };
				}
				return { everyPeerAnswered: false };
			} catch {
				return { everyPeerAnswered: false };
			}
		}

		// Primary pinging all replicas (H21 failsafe check)
		const answers = await Promise.all(
			others.map(async (member) => {
				if (!member.address) return false;
				try {
					const res = await mtlsMemberRequest({
						host: member.address,
						port: this.rpcPort,
						expectedNodeId: member.nodeId,
						method: 'POST',
						path: `/member/${encodeURIComponent(databaseId)}/keepalive`,
						body: { from: this.nodeId },
						trust: this.trust!,
					});
					return res.status === 200;
				} catch {
					return false;
				}
			}),
		);
		return { everyPeerAnswered: answers.every(Boolean) };
	}

	lastAnsweredToPrimary(databaseId: string): number | null {
		return this.lastPrimaryAnswer.get(databaseId) ?? null;
	}
}

/**
 * Autonomous consumer primary discovery for `yoal-dataplane` (HA-PLANES H31, W11-SPEC §6).
 *
 * Queries `GET /member/:dbId/role` across every member over mTLS and applies canonical
 * `selectConsumerTarget`: selects the single highest-generation writable `primary`, failing closed
 * on zero primaries or split-brain ties.
 */
export async function pollConsumerDiscovery(
	entries: DataplaneConsumerDiscoveryEntry[],
	trust: NodeTrustMaterial | null,
): Promise<
	Array<{
		databaseId: string;
		primaryNodeId: string | null;
		generation: number;
		upstream?: { nodeId: string; address: string; port: number; fingerprint: string | null };
	}>
> {
	if (!trust || entries.length === 0) return [];
	return Promise.all(
		entries.map(async (entry) => {
			const answers: ConsumerMemberAnswer[] = await Promise.all(
				entry.members.map(async (member): Promise<ConsumerMemberAnswer> => {
					try {
						const res = await mtlsMemberRequest({
							host: member.address,
							port: entry.memberRpcPort,
							expectedNodeId: member.nodeId,
							method: 'GET',
							path: `/member/${encodeURIComponent(entry.databaseId)}/role`,
							trust,
							timeoutMs: 1_500,
						});
						if (res.status !== 200 || !res.data) {
							return { nodeId: member.nodeId, reachable: false, role: 'rewind', generation: 0 };
						}
						const parsed = databaseMemberProbeSchema.safeParse(res.data);
						if (!parsed.success) {
							return { nodeId: member.nodeId, reachable: false, role: 'rewind', generation: 0 };
						}
						const probe = parsed.data;
						// A read-only / drained primary is not writable; treat as fenced for consumer routing.
						const effectiveRole = probe.role === 'primary' && probe.readOnly ? 'fenced' : probe.role;
						return {
							nodeId: member.nodeId,
							reachable: true,
							role: effectiveRole,
							generation: probe.generation,
						};
					} catch {
						return { nodeId: member.nodeId, reachable: false, role: 'rewind', generation: 0 };
					}
				}),
			);

			const selected = selectConsumerTarget(answers);
			if (!selected.target || selected.generation === null) {
				return {
					databaseId: entry.databaseId,
					primaryNodeId: null,
					generation: selected.generation ?? 0,
				};
			}
			const winner = entry.members.find((m) => m.nodeId === selected.target);
			return {
				databaseId: entry.databaseId,
				primaryNodeId: selected.target,
				generation: selected.generation,
				...(winner
					? {
							upstream: {
								nodeId: winner.nodeId,
								address: winner.address,
								port: winner.providerPort,
								fingerprint: winner.fingerprint,
							},
						}
					: {}),
			};
		}),
	);
}
