import { error, fail } from '@sveltejs/kit';
import { core } from '#lib/server/core.js';
import {
	approvalsFromForm,
	compareToRunning,
	currentChannel,
	defaultUpdateMethod,
	latestVersion,
	readUpdateLog,
	readUpdateStatus,
	requestUpdate,
	rollbackFacts,
	selfUpdateAvailability,
	updateChannelFromForm,
	updateInFlight,
	updateMethodFromForm,
	updatePending,
	updateSource
} from '#lib/server/self-update.js';
import { rolloutActions } from '../../nodes/_rollout.server.js';
import { failStatus, toFormFailure } from '../../_lib/errors.js';
import { fleetView } from './fleet.server.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.principal || !core.ctx.platformIam.can(locals.principal, 'platform:updates'))
		error(403, 'Only platform owners, admins and operators can manage platform updates.');
	const source = updateSource();
	// `?channel=` previews the other channel; the host only switches when an update is requested.
	const hostChannel = currentChannel();
	const channel = updateChannelFromForm(url.searchParams.get('channel')) ?? hostChannel;
	const [latest, canary, stable] = await Promise.all([
		latestVersion(source, { channel }),
		latestVersion(source, { channel: 'canary' }),
		latestVersion(source, { channel: 'stable' })
	]);
	const status = readUpdateStatus();
	const comparison = compareToRunning(latest);
	const preflight = await core.upgrades.preflight({
		targetVersion: latest.ok ? latest.version : comparison.current,
		checkBackupTarget: false
	});
	const snapshots = core.upgrades.listSnapshotBundles().map((bundle) => ({
		dir: bundle.dir,
		createdAt: bundle.manifest.createdAt,
		pinned: bundle.manifest.pinned,
		targetVersion: bundle.manifest.targetVersion,
		hasControlDb: Boolean(bundle.controlDb)
	}));
	return {
		availability: selfUpdateAvailability(),
		source,
		latest,
		channel,
		hostChannel,
		channels: {
			canary: canary.ok ? canary.version : null,
			stable: stable.ok ? stable.version : null
		},
		comparison,
		status,
		log: readUpdateLog(),
		pending: updatePending(),
		inFlight: updateInFlight(status),
		preflight,
		snapshots,
		defaultMethod: defaultUpdateMethod(),
		/** One-click rollback to the previous release, run by the control node's agent (D450). */
		rollback: rollbackView(locals.principal),
		/** Step two: the nodes against this control plane's release (CLUSTERING §3.11). */
		fleet: fleetView(locals.principal)
	};
};

function rollbackView(principal: NonNullable<App.Locals['principal']>) {
	const facts = rollbackFacts();
	return {
		previousVersion: facts.previousVersion,
		current: core.platformRollbacks.current(principal, facts),
		target: core.platformRollbacks.target()
	};
}

export const actions: Actions = {
	// Start, resume and cancel a fleet rollout; the same actions the Servers page uses.
	...rolloutActions,

	check: async ({ locals, request }) => {
		if (!locals.principal || !core.ctx.platformIam.can(locals.principal, 'platform:updates'))
			return fail(403, {
				message: 'Only platform owners, admins and operators can check for updates.'
			});
		// The page posts the channel it is previewing (`?/check` drops the page's own query).
		const channel =
			updateChannelFromForm((await request.formData()).get('channel')) ?? currentChannel();
		const source = updateSource();
		const other = channel === 'canary' ? 'stable' : 'canary';
		const [latest] = await Promise.all([
			latestVersion(source, { force: true, channel }),
			latestVersion(source, { force: true, channel: other })
		]);
		if (!latest.ok) return fail(502, { message: latest.error });
		const comparison = compareToRunning(latest);
		return {
			success: comparison.available
				? `Version ${latest.version} is available on ${channel}.`
				: `You're on the latest ${channel} version (${comparison.current}).`
		};
	},

	// Roll the control plane back to the previous release (D450): the request is handed to the
	// agent on the control-plane host, which starts the root updater through its helper.
	rollback: async ({ locals, request }) => {
		const principal = locals.principal;
		if (!principal || !core.ctx.platformIam.can(principal, 'platform:updates'))
			return fail(403, {
				message: 'Only platform owners, admins and operators can roll the platform back.'
			});
		const data = await request.formData();
		const toVersion = String(data.get('toVersion') ?? '');
		const database = data.get('database') === 'restore' ? 'restore' : 'keep';
		if (updateInFlight())
			return fail(409, { message: 'An update is queued or running. Wait for it to finish first.' });
		try {
			const view = core.platformRollbacks.request(principal, { toVersion, database }, rollbackFacts());
			return {
				success: `Rolling back to ${view.toVersion} on ${view.nodeName}. The dashboard restarts on the previous release; this page reconnects on its own.${view.pausedRolloutId ? ' The fleet rollout in progress is paused.' : ''}`
			};
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	update: async ({ locals, request }) => {
		const principal = locals.principal;
		if (!principal || !core.ctx.platformIam.can(principal, 'platform:updates'))
			return fail(403, {
				message: 'Only platform owners, admins and operators can update the platform.'
			});
		const data = await request.formData();
		const submitted = data.get('method');
		const method = submitted === null ? defaultUpdateMethod() : updateMethodFromForm(submitted);
		if (!method) return fail(400, { message: 'Choose how to install the update.' });
		const submittedChannel = data.get('channel');
		const hostChannel = currentChannel();
		const channel =
			submittedChannel === null ? hostChannel : updateChannelFromForm(submittedChannel);
		if (!channel) return fail(400, { message: 'Choose canary or stable.' });
		const switching = channel !== hostChannel;
		const availability = selfUpdateAvailability();
		if (availability === 'unmanaged')
			return fail(409, {
				message: 'This control plane is not an installed release; there is nothing to update.'
			});
		if (availability === 'not-enabled')
			return fail(409, {
				message:
					'Dashboard updates are not enabled on this host. Run `sudo yoal-update-self check` on the server once.'
			});
		if (updateInFlight()) return fail(409, { message: 'An update is already queued or running.' });
		// Destructive migrations approved in the review dialog: only ones the updater reported.
		const approvals = approvalsFromForm(data.getAll('approve'), readUpdateStatus()?.approval);
		if (!approvals)
			return fail(409, {
				message:
					'The migrations waiting for approval have changed since this page loaded. Reload it and review them again.'
			});

		// Re-check now rather than trusting the page: the button may be minutes old. A build reads
		// VERSION at the configured ref; a download only considers signed published releases.
		const latest = await latestVersion(updateSource(), { force: true, method, channel });
		const comparison = compareToRunning(latest);
		// A channel switch is still sent when nothing is newer: the updater records the channel
		// and stays put until that channel passes the running version (it never downgrades).
		if (latest.ok && !comparison.available && !switching)
			return fail(409, {
				message: `Already on the latest ${channel} version (${comparison.current}).`
			});
		if (!latest.ok && (method === 'download' || channel === 'stable'))
			return fail(409, { message: latest.error });

		const target = latest.ok && comparison.available ? latest.version : null;
		try {
			requestUpdate(principal, target, method, channel, approvals);
		} catch (cause) {
			core.ctx.audit.record({
				principal,
				action: 'platform.update',
				resource: 'platform',
				args: {
					from: comparison.current,
					to: target,
					method,
					channel,
					approvedMigrations: approvals.map((approval) => approval.id)
				},
				result: 'error',
				error: (cause as Error).message
			});
			return fail(500, { message: `Could not queue the update: ${(cause as Error).message}` });
		}
		core.ctx.audit.record({
			principal,
			action: 'platform.update',
			resource: 'platform',
			args: {
				from: comparison.current,
				to: target,
				method,
				channel,
				approvedMigrations: approvals.map((approval) => approval.id)
			},
			result: 'ok'
		});
		if (approvals.length > 0)
			return {
				success: `Approved ${approvals.map((approval) => approval.id).join(', ')}. Updating to ${target ?? 'the newest version'}; the control database is snapshotted before the migration runs.`
			};
		const how =
			method === 'build'
				? 'building it from source on this server'
				: method === 'download'
					? 'downloading the signed release'
					: 'installing the newest version';
		if (switching && !target)
			return {
				success: `Switching this host to the ${channel} channel. It stays on ${comparison.current} until ${channel} has a newer release, then updates as usual.`
			};
		return {
			success: target
				? `Updating to ${target} on ${channel} by ${how}. The dashboard restarts near the end; this page reconnects on its own.`
				: `Update requested (${how}). The updater checks GitHub itself and installs the newest version, if any.`
		};
	}
};
