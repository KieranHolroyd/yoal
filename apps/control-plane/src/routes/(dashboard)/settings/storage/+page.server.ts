import { error, fail, redirect } from '@sveltejs/kit';
import {
	poolCreateSchema,
	poolUpdateSchema,
	storageDefaultTargets,
	storageKinds,
	type StorageDefaultInput,
	type StorageDefaultTarget
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { failStatus, formBoolean, formString, toFormFailure } from '../../_lib/errors.js';
import type { Actions, PageServerLoad } from './$types';

/** Disk pools (docs/POOLFS.md §7, D268); the service sits on the core context. */
const pools = () => core.pools;

/**
 * Settings → Storage (docs/STORAGE.md §5): defaults per kind, then disk pools (only while the
 * `DISK_POOLS` flag is on), then each node's disks.
 */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	if (!core.ctx.platformIam.can(principal, 'platform:storage'))
		error(403, 'Storage is platform infrastructure; a platform operator or admin manages it.');
	const overview = core.disks.overview(principal);
	return {
		overview,
		pools: pools().enabled() ? pools().overview(principal) : null,
		shares: core.shares.list(principal).length,
		onboarding: url.searchParams.has('onboarding') || overview.onboarding === 'pending'
	};
};

function act<T>(fn: () => T, success: string) {
	try {
		fn();
	} catch (caught) {
		return fail(failStatus(caught), toFormFailure(caught));
	}
	return { success };
}

function tierField(data: FormData): 'fast' | 'bulk' | undefined {
	const value = formString(data, 'tier');
	return value === 'fast' || value === 'bulk' ? value : undefined;
}

const unreadable = () =>
	fail(400, { message: 'The form sent something unreadable. Reload the page and try again.' });

/** A hidden JSON field from the pool dialog: absent → undefined; unparseable → a form failure. */
function jsonField(
	data: FormData,
	key: string
): { value: unknown } | { failure: ReturnType<typeof unreadable> } {
	const raw = formString(data, key);
	if (!raw) return { value: undefined };
	try {
		return { value: JSON.parse(raw) as unknown };
	} catch {
		return { failure: unreadable() };
	}
}

/** Drop undefined keys so the pool schemas apply their defaults (and update leaves fields alone). */
function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}

/** An integer field, or undefined when empty (the schema's default applies). */
function intField(data: FormData, key: string): number | undefined {
	const raw = formString(data, key);
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isFinite(value) ? Math.round(value) : Number.NaN;
}

const poolFieldLabels: Record<string, string> = {
	name: 'Name',
	tier: 'Tier',
	minFreeGb: 'Keep free on each disk',
	tiering: 'Tiering',
	members: 'Members',
	fastHighWatermark: 'Make room on fast disks above',
	fastLowWatermark: 'Down to',
	promoteAfterHits: 'Opens that make a file hot',
	minResidencySeconds: 'Keep a moved file in place',
	moverRateMBps: 'Mover speed limit',
	diskIds: 'Disks',
	nodeId: 'Node',
	externalWitness: 'External witness',
	host: 'IP address'
};

/**
 * The pool schemas are checked here first so a bad field reads as a form message; the service
 * parses them again, but a ZodError from it would surface as an unexpected error.
 */
function zodFailure(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>) {
	const issue = issues[0];
	const key = [...(issue?.path ?? [])].reverse().find((part) => typeof part === 'string');
	const label = typeof key === 'string' ? poolFieldLabels[key] : undefined;
	const message = issue?.message ?? 'Check the form and try again.';
	return fail(400, { message: key === 'name' || !label ? message : `${label}: ${message}` });
}

/** The schema bounds each watermark but not their order (docs/POOLFS.md §3.4). */
function watermarkFailure(tiering: { fastHighWatermark: number; fastLowWatermark: number } | undefined) {
	if (!tiering || tiering.fastLowWatermark < tiering.fastHighWatermark) return null;
	return fail(400, {
		message: 'Tiering: the fill to make room down to must be below the fill that starts it.'
	});
}

export const actions: Actions = {
	addDisk: async ({ request, locals }) => {
		const data = await request.formData();
		const name = formString(data, 'name');
		let message = '';
		const result = act(() => {
			const disk = core.disks.add(locals.principal!, {
				node: formString(data, 'nodeId'),
				candidate: formString(data, 'candidate'),
				...(name ? { name } : {}),
				...(tierField(data) ? { tier: tierField(data) } : {})
			});
			message =
				disk.status === 'ready'
					? `“${disk.name}” is ready. New services can be stored on it.`
					: `Mounting “${disk.name}” at ${disk.mountPath}. It is ready as soon as the node reports it (about a minute).`;
		}, '');
		return 'success' in result ? { success: message } : result;
	},

	updateDisk: async ({ request, locals }) => {
		const data = await request.formData();
		const name = formString(data, 'name');
		return act(
			() =>
				core.disks.update(locals.principal!, formString(data, 'id'), {
					...(name ? { name } : {}),
					...(tierField(data) ? { tier: tierField(data) } : {})
				}),
			'Disk saved. New services follow the tier; nothing already stored moves.'
		);
	},

	removeDisk: async ({ request, locals }) => {
		const data = await request.formData();
		let unmounting = false;
		const result = act(() => {
			unmounting = core.disks.remove(locals.principal!, formString(data, 'id')).unmounting;
		}, '');
		if (!('success' in result)) return result;
		return {
			success: unmounting
				? 'Unmounting the disk on its node. Its files stay on the disk.'
				: 'Disk removed from Yoal. Its files and mount were left alone.'
		};
	},

	profileDisk: async ({ request, locals }) => {
		const data = await request.formData();
		return act(
			() => core.disks.profile(locals.principal!, formString(data, 'id')),
			'Profiling the disk. Results appear here in about a minute.'
		);
	},

	saveDefaults: async ({ request, locals }) => {
		const data = await request.formData();
		const defaults: StorageDefaultInput[] = storageKinds.flatMap((kind) => {
			const target = formString(data, `${kind}.target`);
			return (storageDefaultTargets as readonly string[]).includes(target)
				? [{ kind, target: target as StorageDefaultTarget }]
				: [];
		});
		if (defaults.length === 0)
			return fail(400, { message: 'Pick a default for at least one kind of service.' });
		const finish = formBoolean(data, 'finish');
		const result = act(() => {
			core.disks.setDefaults(locals.principal!, { defaults });
			if (finish) core.disks.setOnboarding(locals.principal!, { state: 'done' });
		}, 'Defaults saved. New services start with them; nothing already created moved.');
		if (finish && 'success' in result) redirect(303, '/settings/storage');
		return result;
	},

	// Disk pools (docs/POOLFS.md §7). The service refuses every one of these while DISK_POOLS is off.

	createPool: async ({ request, locals }) => {
		const data = await request.formData();
		const members = jsonField(data, 'members');
		if ('failure' in members) return members.failure;
		const tiering = jsonField(data, 'tiering');
		if ('failure' in tiering) return tiering.failure;
		const externalWitness = jsonField(data, 'externalWitness');
		if ('failure' in externalWitness) return externalWitness.failure;
		const parsed = poolCreateSchema.safeParse(
			defined({
				name: formString(data, 'name'),
				tier: tierField(data),
				minFreeGb: intField(data, 'minFreeGb'),
				tiering: tiering.value,
				members: members.value ?? [],
				externalWitness: externalWitness.value
			})
		);
		if (!parsed.success) return zodFailure(parsed.error.issues);
		const order = watermarkFailure(parsed.data.tiering);
		if (order) return order;
		let name = '';
		const result = act(() => {
			name = pools().create(locals.principal!, parsed.data).name;
		}, '');
		if (!('success' in result)) return result;
		return { success: `Pool “${name}” created. It starts on its nodes within a minute.` };
	},

	updatePool: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const members = jsonField(data, 'members');
		if ('failure' in members) return members.failure;
		const tiering = jsonField(data, 'tiering');
		if ('failure' in tiering) return tiering.failure;
		const externalWitness = jsonField(data, 'externalWitness');
		if ('failure' in externalWitness) return externalWitness.failure;
		const parsed = poolUpdateSchema.safeParse(
			defined({
				tier: tierField(data),
				minFreeGb: intField(data, 'minFreeGb'),
				tiering: tiering.value,
				members: members.value,
				externalWitness: externalWitness.value
			})
		);
		if (!parsed.success) return zodFailure(parsed.error.issues);
		const input = parsed.data;
		const order = watermarkFailure(input.tiering);
		if (order) return order;
		let name = '';
		let restarts = false;
		const result = act(() => {
			const before = pools().get(locals.principal!, id);
			restarts =
				input.tiering !== undefined ||
				input.members !== undefined ||
				input.externalWitness !== undefined ||
				(input.minFreeGb !== undefined && input.minFreeGb !== before.minFreeGb);
			name = pools().update(locals.principal!, id, input).name;
		}, '');
		if (!('success' in result)) return result;
		return {
			success: restarts
				? `Pool “${name}” saved. Each node restarts it within a minute; its files are unavailable for a few seconds.`
				: `Pool “${name}” saved.`
		};
	},

	upgradePool: async ({ request, locals }) => {
		const data = await request.formData();
		let name = '';
		let version = '';
		const result = act(() => {
			const pool = pools().update(locals.principal!, formString(data, 'id'), { upgrade: true });
			name = pool.name;
			version = pool.version;
		}, '');
		if (!('success' in result)) return result;
		return {
			success: `Updating “${name}” to yoal-pool ${version}. Each node restarts it within a minute; its files are unavailable for a few seconds.`
		};
	},

	deletePool: async ({ request, locals }) => {
		const data = await request.formData();
		let keptAt = '';
		const result = act(() => {
			keptAt = pools().remove(locals.principal!, formString(data, 'id')).filesKeptAt;
		}, '');
		if (!('success' in result)) return result;
		return {
			success: `Pool deleted. Each node stops it within a minute; the files stay on each disk under ${keptAt}, as plain files.`
		};
	},

	benchPool: async ({ request, locals }) => {
		const data = await request.formData();
		const kind = formString(data, 'kind');
		if (kind !== 'disk' && kind !== 'net') return fail(400, { message: 'Pick a disk or a network test.' });
		return act(
			() =>
				pools().bench(
					locals.principal!,
					formString(data, 'id'),
					kind === 'disk'
						? { kind: 'disk' }
						: {
								kind: 'net',
								fromNodeId: formString(data, 'fromNodeId'),
								toNodeId: formString(data, 'toNodeId')
							}
				),
			kind === 'disk'
				? 'Testing the pool’s speed. Results appear here in about a minute.'
				: 'Testing the network between the two nodes. Results appear here in about a minute.'
		);
	},

	/** After a failover: move the pool's disk and what is stored on it to the lease holder (§7.6). */
	followPool: async ({ request, locals }) => {
		const data = await request.formData();
		let summary = '';
		const result = act(() => {
			const report = pools().follow(locals.principal!, formString(data, 'id'));
			const moved = [
				...report.databases.map((name) => `database ${name}`),
				...report.storage.map((name) => `object storage ${name}`),
				...report.queues.map((name) => `queue ${name}`),
				...(report.volumes.length ? [`${report.volumes.length} app volume${report.volumes.length === 1 ? '' : 's'}`] : [])
			];
			summary = `${moved.length ? `Moved ${moved.join(', ')}` : 'Moved the pool'}; ${report.workloads} app ${report.workloads === 1 ? 'copy restarts' : 'copies restart'} on the new node.${report.skipped.length ? ` Not moved: ${report.skipped.join('; ')}.` : ''}`;
		}, '');
		if (!('success' in result)) return result;
		return { success: summary };
	},

	/** The external witness's install script. It carries the pool token; the service audits it. */
	witnessSetup: async ({ request, locals }) => {
		const data = await request.formData();
		try {
			return { script: pools().witnessSetup(locals.principal!, formString(data, 'id')).script };
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	skipOnboarding: async ({ locals }) => {
		const result = act(
			() => core.disks.setOnboarding(locals.principal!, { state: 'skipped' }),
			'Using the system disk for now.'
		);
		if ('success' in result) redirect(303, '/settings/storage');
		return result;
	}
};
