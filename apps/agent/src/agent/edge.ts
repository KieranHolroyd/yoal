/**
 * The edge: Caddy liveness, TLS options, shared-certificate refresh and the ingress health word
 * (HA-PLAN H19/H20). Methods of `AgentRuntime`, attached to its prototype in agent-runtime.ts.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { ingressHealthWords, type DesiredState, type IngressHealth } from '@yoal/contracts';
import type { TlsOptions } from '@yoal/site-config';
import { tlsSubjects } from '../caddy-config.ts';
import { CERTIFICATE_REFRESH_MS } from '../certificates.ts';
import { tlsCertFingerprint } from '../certs.ts';
import {
	certificateProbeName,
	ingressHealth,
	ingressHealthWord,
	loadedCertificateFingerprint,
} from '../ingress-health.ts';
import { atomicWriteFile } from '../state.ts';
import { normalizeHost } from '../verify.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, sleep, log } from './util.ts';

/** `@id` present in every config the agent loads (site-config's catch-all route). */
const CONVERGED_SENTINEL_ID = 'catch-all';

export const edgeMethods = {
	/**
	 * The 6-hour refresh of the shared-certificate activation (CLUSTERING §7.3). Converge also
	 * checks after a desired-state change, which is what a renewal causes; this covers a change that
	 * somehow did not bump the version.
	 */
	async certificateLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(CERTIFICATE_REFRESH_MS, this.shutdownController.signal);
			if (!this.running) break;
			await this.certificateDelivery.refresh().catch((error: unknown) => {
				log('warn', `Shared certificate refresh failed: ${errorText(error)}`);
			});
		}
	},

	/** Best-effort content domain for the cert probe; never throws. */
	contentDomain(this: AgentRuntime, state: DesiredState): string | null {
		try {
			return this.config.contentDomain ?? (state.contentDomain || deriveContentDomain(state));
		} catch {
			return null;
		}
	},

	tlsOptions(this: AgentRuntime, state: DesiredState): TlsOptions {
		const domain =
			this.config.contentDomain ?? (state.contentDomain || deriveContentDomain(state));
		// Desired state wins when the ingress set renders it: a worker that gained the role did not
		// get an ACME email in its env file (HA-PLAN G5). The token is a secret and comes from the
		// activation cache, never from here.
		const desired = state.ingress?.tls;
		const email = desired?.email ?? this.config.acmeEmail ?? '';
		const ca = desired?.ca ?? this.config.acmeCa;
		const cloudflareApiToken = this.ingressSecrets?.cloudflareApiToken ?? this.config.cloudflareApiToken;
		const platformHost = state.ingress?.platform?.host ?? this.config.platformHost;
		return {
			email,
			subjects: tlsSubjects(domain, platformHost ? [platformHost] : []),
			httpRedirect: true,
			...(ca ? { ca } : {}),
			...(cloudflareApiToken ? { cloudflareApiToken } : {}),
		};
	},

	/**
	 * The health endpoint's state file (HA-PLAN H19). Recomputed every few seconds so the drift
	 * window expires on its own even if nothing is reconciling, and written only when the word
	 * changes so Caddy never reloads for it.
	 */
	async ingressHealthLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await this.refreshIngressHealth().catch((error) => log('warn', `Ingress health update failed: ${errorText(error)}`));
			await sleep(5_000, this.shutdownController.signal);
		}
	},

	/** Compute this node's health and publish the word Caddy reads. No-op on a non-ingress. */
	async refreshIngressHealth(this: AgentRuntime): Promise<void> {
		if (!this.ingress) {
			this.latestIngressHealth = null;
			if (this.healthWord !== null) await this.writeIngressHealthWord(null);
			return;
		}
		this.latestIngressHealth = await this.computeIngressHealth();
		this.lastIngressHealthAt = Date.now();
		await this.writeIngressHealthWord(ingressHealthWord(this.latestIngressHealth));
	},

	async computeIngressHealth(this: AgentRuntime): Promise<IngressHealth> {
		const applied = this.appliedState;
		// Dark for a drill: fail the probe so steering withdraws this ingress like a lost one. A node
		// cut off from the control plane cannot vouch for its routes, hence `desired-state`.
		if (this.offlineDrill.active(Date.now()))
			return {
				status: 'unready',
				reason: 'desired-state',
				desiredStateVersion: this.desired?.version ?? null,
				appliedStateVersion: applied?.version ?? null,
				certificateFingerprint: null,
			};
		const missingReleases: string[] = [];
		const now = Date.now();
		// Use the release store's in-memory set on normal ticks and re-stat disk once a minute so
		// an externally deleted release dir is still caught without statting every release every 5 s (H6).
		const verifyOnDisk = now - this.lastReleaseStatAt >= 60_000;
		if (applied) {
			for (const release of applied.releases) {
				const present = verifyOnDisk
					? await this.releases.hasRelease(release.sha256)
					: (this.releases.hasCachedRelease(release.sha256) ?? (await this.releases.hasRelease(release.sha256)));
				if (!present) missingReleases.push(release.sha256);
			}
			if (verifyOnDisk) this.lastReleaseStatAt = now;
		}
		return ingressHealth({
			draining: this.lameDuck.draining,
			caddyOk: this.caddyOk,
			desiredStateVersion: this.desired?.version ?? null,
			appliedStateVersion: applied?.version ?? null,
			lastConvergedAt: this.lastReconcileSuccessAt > 0 ? this.lastReconcileSuccessAt : null,
			now,
			missingReleases,
			expectedCertificateFingerprint: this.ingress?.certificateFingerprint ?? null,
			loadedCertificateFingerprint: await this.servedCertificateFingerprint(),
		});
	},

	/**
	 * The certificate this node's Caddy serves, cached for a minute. Null when TLS is off. TLS is on
	 * when the env says so or, on an ingress-set worker, when desired state does (the same rule the
	 * Caddy render uses). A joined worker's env says `YOAL_TLS=0` and `YOAL_CERT_PROBE_ADDR=off`
	 * (the expiry probe of a node that never terminated TLS), so with ingress TLS from desired state
	 * the fleet check reads the :443 listener that the render adds.
	 */
	async servedCertificateFingerprint(this: AgentRuntime): Promise<string | null> {
		const ingressTls = Boolean(this.desired?.ingress?.tls);
		const tls = this.config.tls || ingressTls;
		const probe = this.config.certProbe ?? (ingressTls ? { host: '127.0.0.1', port: 443 } : null);
		if (!probe || !tls) return null;
		const now = Date.now();
		if (this.fingerprintRead && now - this.fingerprintRead.at < 60_000) return this.fingerprintRead.value;
		const contentDomain = this.desired ? this.contentDomain(this.desired) : this.config.contentDomain;
		const servername = certificateProbeName(contentDomain || null, this.certificateDelivery.hosts());
		const leaf = servername ? await tlsCertFingerprint(probe, servername) : null;
		const value = loadedCertificateFingerprint(leaf, {
			fleet: this.certificateDelivery.fingerprint(),
			fingerprints: this.certificateDelivery.fingerprints(),
		});
		this.fingerprintRead = { value, at: now };
		return value;
	},

	/** Serialise word writes and never let a stale `ok` land while the node is draining. */
	writeIngressHealthWord(this: AgentRuntime, word: string | null): Promise<void> {
		const effective = word === ingressHealthWords.ok && this.lameDuck.draining ? ingressHealthWords.draining : word;
		if (this.healthWordWritten && effective === this.healthWord) return this.healthWriteChain;
		const next = this.healthWriteChain.then(() => this.writeIngressHealthWordNow(effective));
		this.healthWriteChain = next.catch(() => undefined);
		return next;
	},

	async writeIngressHealthWordNow(this: AgentRuntime, word: string | null): Promise<void> {
		if (this.healthWordWritten && word === this.healthWord) return;
		const dir = this.config.ingressHealthDir;
		await fs.mkdir(dir, { recursive: true, mode: 0o755 }).catch(() => undefined);
		if (word !== null && word !== this.healthWord) {
			const path = join(dir, word);
			await atomicWriteFile(path, '');
			// Caddy runs as another user; the matcher only stats the path, but 0644 keeps it legible.
			await fs.chmod(path, 0o644).catch(() => undefined);
		}
		for (const other of Object.values(ingressHealthWords)) {
			if (other !== word) await fs.rm(join(dir, other), { force: true }).catch(() => undefined);
		}
		this.healthWord = word;
		this.healthWordWritten = true;
	},

	async checkCaddy(this: AgentRuntime): Promise<void> {
		// One tiny `/id/catch-all` call proves both Caddy liveness and whether our config survived
		// a Caddy restart (docs/IDLE-COST.md H6). A restarted Caddy comes back with the bootstrap
		// Caddyfile (404 on the sentinel id), so `hasId` returns false without throwing.
		try {
			const hasSentinel = await this.caddy.hasId(CONVERGED_SENTINEL_ID, this.shutdownController.signal);
			this.caddyOk = true;
			if (this.convergedVersion !== null && !hasSentinel) {
				log('warn', 'Caddy lost the Yoal config (restart?); re-applying routes');
				this.convergedVersion = null;
			}
		} catch {
			this.caddyOk = false;
		}
	},
};

export type EdgeMethods = typeof edgeMethods;

/** Fall back to stripping the site label from any route host when desired state omits it. */
function deriveContentDomain(state: DesiredState): string {
	const host = state.routes[0] ? normalizeHost(state.routes[0].host) : '';
	const labels = host.split('.');
	if (labels.length < 3) throw new Error('Cannot determine the content domain for TLS');
	return labels.slice(1).join('.');
}
