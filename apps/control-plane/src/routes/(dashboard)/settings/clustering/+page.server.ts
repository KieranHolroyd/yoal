import { fail } from '@sveltejs/kit';
import { featureEnvKey, systemToggleChanges } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { queuePlatformConfig } from '#lib/server/platform-config-queue.js';
import { failStatus, formBoolean, formString, toFormFailure } from '../../_lib/errors.js';
import { requireOwnerPage } from '../_platform.server.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
	const principal = requireOwnerPage(locals);
	const names = Object.fromEntries(core.nodes.overlayGraph().nodes.map((node) => [node.id, node.name]));
	return {
		config: core.cluster.get(),
		/** HA mode (D519): the switch, and whatever holds it on. */
		haMode: core.cluster.haMode(),
		/** Sent here from an HA page while HA mode is off (`ha-mode.ts`). */
		haRedirected: url.searchParams.get('ha') === 'off',
		failover: core.failover.status(principal),
		mesh: { ...core.overlayMesh.view(principal), names }
	};
};

export const actions: Actions = {
	/**
	 * HA mode (D519): show or hide every HA page, check and alert. Off also turns off what runs HA:
	 * databases, planes, steering and failover here, then the HA `YOAL_FEATURE_*` lines through the
	 * root helper, which rewrites yoal.env and restarts the control plane.
	 */
	haMode: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const data = await request.formData();
		const enabled = formBoolean(data, 'enabled');
		if (enabled) {
			try {
				core.cluster.update(principal, { ha: { enabled } });
			} catch (caught) {
				return fail(failStatus(caught), { ...toFormFailure(caught), section: 'ha' });
			}
			return {
				success: 'HA mode is on. High availability is under System → High availability.',
				section: 'ha'
			};
		}
		let off;
		try {
			off = await core.cluster.turnHaModeOff(principal);
		} catch (caught) {
			return fail(failStatus(caught), { ...toFormFailure(caught), section: 'ha' });
		}
		const notes = [
			...off.left.map((hold) => `${hold.title}. ${hold.fix}`),
			...off.notes
		];
		if (off.flags.length === 0)
			return {
				success:
					off.left.length > 0
						? 'HA is turned off apart from what is listed. HA mode goes off once that is done.'
						: 'HA mode is off. High availability pages, checks and alerts are hidden.',
				notes,
				section: 'ha'
			};
		const lines = off.flags.map((flag) => featureEnvKey(flag));
		const { set, unset } = systemToggleChanges(Object.fromEntries(lines.map((key) => [key, false])), process.env);
		const controlHosts = (core.failover.status(principal).controlPlane ?? []).length;
		const queued =
			controlHosts > 1
				? {
						ok: false as const,
						message: `This install has ${controlHosts} control-plane hosts and each keeps its own yoal.env.`
					}
				: queuePlatformConfig(
						principal,
						{ action: 'configure', section: 'system', set: set as Record<string, string>, unset },
						`Turning ${lines.length} HA ${lines.length === 1 ? 'switch' : 'switches'} off. The dashboard restarts for a few seconds.`
					);
		if (!queued.ok)
			return {
				success: 'HA is turned off apart from its yoal.env switches.',
				notes: [
					`${queued.message} Remove ${lines.join(', ')} from yoal.env on every control-plane host and restart it (systemctl restart yoal-control-plane); HA mode goes off once none is set.`,
					...notes
				],
				section: 'ha'
			};
		return {
			success: `HA is turned off. ${queued.success}${queued.local ? '' : ' HA mode reads off once it is back.'}`,
			notes,
			section: 'ha'
		};
	},

	save: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const data = await request.formData();
		const raw = String(data.get('config') ?? '').trim();
		if (!raw) return fail(400, { message: 'Configuration is empty.' });
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return fail(400, { message: 'Configuration must be valid JSON.' });
		}
		try {
			core.cluster.update(principal, parsed);
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		return { success: 'Cluster configuration saved.' };
	},

	/** Overlay mode (CLUSTERING §4.7, D240): `hub`, or `mesh` for direct node-to-node paths. */
	overlay: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const data = await request.formData();
		const mode = formBoolean(data, 'mesh') ? 'mesh' : 'hub';
		try {
			core.cluster.update(principal, { overlay: { mode } });
		} catch (caught) {
			return fail(failStatus(caught), { ...toFormFailure(caught), section: 'overlay' });
		}
		return {
			success:
				mode === 'mesh'
					? 'Mesh mode is on. Node pairs move to direct paths as their handshakes succeed.'
					: 'Mesh mode is off. Every node pair goes back to the hubs.',
			section: 'overlay'
		};
	},

	/** Fleet node updates (CLUSTERING §3.11, D217): rollout defaults and `autoRollout`. */
	updates: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const data = await request.formData();
		const number = (key: string) => {
			const raw = formString(data, key);
			const value = Number(raw);
			return raw && Number.isFinite(value) ? value : raw;
		};
		const canary = formString(data, 'canary');
		try {
			core.cluster.update(principal, {
				updates: {
					autoRollout: formBoolean(data, 'autoRollout'),
					strategy: formString(data, 'strategy'),
					batchSize: number('batchSize'),
					drain: formBoolean(data, 'drain'),
					soakSeconds: number('soakSeconds'),
					maxFailures: number('maxFailures'),
					// Blank follows the strategy (on, except for parallel); undefined clears a saved choice.
					canary: canary === 'true' ? true : canary === 'false' ? false : undefined
				}
			});
		} catch (caught) {
			return fail(failStatus(caught), { ...toFormFailure(caught), section: 'updates' });
		}
		return { success: 'Node update settings saved.', section: 'updates' };
	}
};
