import {
	CLUSTER_CONFIG_KEY,
	clusterConfigSchema,
	DEFAULT_HA_PLANES,
	HA_MODE_FLAGS,
	clusterConfigUpdateSchema,
	haInitPlanesPlan,
	haPlaneNames,
	PLATFORM_HOST_PORTS,
	profileFromHaPlanes,
	RESERVED_LATER_HOST_PORTS,
	resolveHaPlanes,
	type ClusterConfig,
	type ClusterConfigUpdate,
	type HaModeHold,
	type HaModeOffResult,
	type HaModeView,
	type HaPlanes,
	type Principal,
} from '@yoal/contracts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { CoreError, ValidationError } from './errors.ts';
import { assertRegionWrites } from './region-gate.ts';
import { haBlockers } from './ha-preflight.ts';
import { buildSystemPrincipal } from './iam/system.ts';

/**
 * Cluster configuration (System → Server networking). One settings row, cached and re-read on save.
 * Platform-wide: platform admins read it (`view`), and only a platform admin's own dashboard
 * session changes it (`update`; API keys and OAuth tokens never carry platform scope, D107).
 * `get()` is the unchecked internal read the scheduler, nodes and replicas use.
 */
export class ClusterConfigService {
	#cache: ClusterConfig | null = null;
	/** The stored HA mode choice (D519); null when nobody has chosen. Kept apart from the effective value. */
	#chosen: boolean | null = null;

	constructor(private readonly ctx: CoreContext) {}

	get(): ClusterConfig {
		if (this.#cache) return this.#cache;
		let raw: unknown = {};
		try {
			const row = this.ctx.sqlite
				.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?')
				.get(CLUSTER_CONFIG_KEY);
			if (row) raw = JSON.parse(row.value);
		} catch {
			// First boot or a hand-edited row: defaults are the documented behaviour.
		}
		const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
		const rawHa = rawObj.ha && typeof rawObj.ha === 'object' ? (rawObj.ha as Record<string, unknown>) : {};
		const planes = resolveHaPlanes(rawHa as { profile?: ClusterConfig['ha']['profile']; planes?: Partial<HaPlanes> }, {
			controlStandby: featureEnabled(this.ctx.config, 'CONTROL_STANDBY'),
		});
		const parsed = clusterConfigSchema.parse({
			overlay: {},
			endpoints: {},
			replicas: {},
			database: {},
			storage: {},
			controlPlane: {},
			failover: {},
			scheduling: {},
			updates: {},
			ingress: {},
			steering: {},
			...rawObj,
			ha: { ...rawHa, planes },
		});
		this.#chosen = typeof rawHa.enabled === 'boolean' ? rawHa.enabled : null;
		// HA mode is what was chosen, but never off while HA runs here (an install that never chose
		// starts on only if it already runs HA, so a single host starts off).
		parsed.ha.enabled = this.#chosen === true || this.#holds(parsed).length > 0;
		this.#cache = parsed;
		return this.#cache;
	}

	/**
	 * HA mode (D519) as System → Server networking shows it: the effective value, the stored choice, and
	 * what is holding it on. Read fresh (not from the cache) because a database can be armed
	 * without a cluster configuration save.
	 */
	haMode(): HaModeView {
		const config = this.get();
		const holds = this.#holds(config);
		return { enabled: config.ha.enabled || holds.length > 0, chosen: this.#chosen, holds };
	}

	/** Whether HA surfaces, checks and alerts are shown (D519). Cached: cheap enough for every request. */
	haModeEnabled(): boolean {
		return this.get().ha.enabled;
	}

	/** Everything in force that is high availability, each with how to stop it. */
	#holds(config: ClusterConfig): HaModeHold[] {
		const holds: HaModeHold[] = [];
		for (const flag of HA_MODE_FLAGS)
			if (featureEnabled(this.ctx.config, flag))
				holds.push({
					id: `flag:${flag}`,
					title: `YOAL_FEATURE_${flag} is on`,
					fix: 'Turning HA mode off removes it from yoal.env and restarts the control plane.',
				});
		const planes = config.ha.planes;
		// Name the planes that run HA: the profile follows the workloads plane only, so "the profile
		// is single" can be true while the agent or control plane still runs HA.
		const onPlanes = [
			planes.workloads !== 'single' ? `workloads ${planes.workloads}` : '',
			planes.agent !== 'standard' ? `agent ${planes.agent}` : '',
			planes.controlPlane !== 'single' ? `control plane ${planes.controlPlane}` : '',
		].filter(Boolean);
		if (config.ha.profile !== 'single' || onPlanes.length > 0)
			holds.push({
				id: 'profile',
				title:
					onPlanes.length > 0
						? `${onPlanes.length === 1 ? 'An HA plane is' : 'HA planes are'} on (${onPlanes.join(', ')})`
						: `The HA profile is ${config.ha.profile}`,
				fix: 'Turning HA mode off sets every plane back to single (as `yoal ha init --profile single`).',
			});
		if (config.steering.driver !== 'direct' || config.steering.stacked.length > 0)
			holds.push({
				id: 'steering',
				title: `Traffic steering uses ${[config.steering.driver, ...config.steering.stacked].join(' + ')}`,
				fix: 'Turning HA mode off sets steering back to direct with nothing stacked.',
			});
		if (config.failover.enabled)
			holds.push({
				id: 'failover',
				title: 'Automatic failover is on',
				fix: 'Turning HA mode off turns automatic failover off.',
			});
		try {
			const armed = this.ctx.sqlite
				.query<{ name: string; failover_mode: string; durability: string }, []>(
					"SELECT name, failover_mode, durability FROM databases WHERE deleted_at IS NULL AND (failover_mode = 'auto' OR durability = 'sync') ORDER BY name LIMIT 20",
				)
				.all();
			for (const row of armed)
				holds.push({
					id: `database:${row.name}`,
					title: `Database ${row.name} has ${[row.failover_mode === 'auto' ? 'automatic failover' : '', row.durability === 'sync' ? 'synchronous durability' : ''].filter(Boolean).join(' and ')}`,
					fix: `Turning HA mode off sets ${row.name} back to manual failover and async durability.`,
				});
		} catch {
			// No databases table yet (first boot, narrow test databases): nothing is armed.
		}
		return holds;
	}

	/** The configuration for a surface: platform admins only. */
	view(principal: Principal): ClusterConfig {
		if (!this.ctx.platformIam.canView(principal))
			throw new CoreError('forbidden', 'Only a platform admin role can read the cluster configuration.', 403);
		return this.get();
	}

	/**
	 * Turn HA mode off and everything that holds it on (D519): disarm every database's automatic
	 * failover and synchronous durability, put every HA plane back to single (reverting what
	 * `ha init` recorded it changed), steering back to direct and automatic failover off, all in one
	 * cluster write. The `HA_MODE_FLAGS` still on come back in `flags`: only the root helper can
	 * take them out of yoal.env, so the caller queues that and the restart. Until the control plane
	 * restarts without them the mode reads on, held by those flags alone. HA records are kept.
	 */
	async turnHaModeOff(principal: Principal): Promise<HaModeOffResult> {
		if (!this.ctx.platformIam.canAdminister(principal))
			throw new CoreError('forbidden', 'Only a platform admin role signed in to the dashboard can turn HA mode off.', 403);
		const left: HaModeHold[] = [];
		const notes: string[] = [];
		// Databases first: `setDurability` needs SYNC_REPLICA, which is still on until the restart.
		let armed: { org_id: string; name: string; failover_mode: string; durability: string }[] = [];
		try {
			armed = this.ctx.sqlite
				.query<{ org_id: string; name: string; failover_mode: string; durability: string }, []>(
					"SELECT org_id, name, failover_mode, durability FROM databases WHERE deleted_at IS NULL AND (failover_mode = 'auto' OR durability = 'sync') ORDER BY name",
				)
				.all();
		} catch {
			// No databases table yet: nothing is armed.
		}
		for (const row of armed) {
			const system = buildSystemPrincipal('system:ha-mode', row.org_id);
			try {
				if (row.failover_mode === 'auto') await this.ctx.failoverPolicies.disarm(system, row.name);
				if (row.durability === 'sync') await this.ctx.databaseMembers.setDurability(system, row.name, { durability: 'async' });
			} catch (error) {
				left.push({
					id: `database:${row.name}`,
					title: `Database ${row.name} could not be set back to manual failover and async durability: ${error instanceof Error ? error.message : String(error)}`,
					fix: `Run \`yoal db failover ${row.name} --disarm\` and \`yoal db durability ${row.name} --async\`, then turn HA mode off again.`,
				});
			}
		}
		const current = this.get();
		if (current.steering.driver !== 'direct' || current.steering.stacked.length > 0)
			notes.push(
				'Steering is back to direct, but what a driver put at the provider (a keepalived VIP, DNS records, a balancer pool or webhook target) stays: withdraw it by hand.',
			);
		const plan = haInitPlanesPlan({ ...DEFAULT_HA_PLANES }, {}, {
			applied: current.ha.applied,
			appliedByPlane: current.ha.appliedByPlane,
			currentPlanes: current.ha.planes,
			targetedPlanes: [...haPlaneNames],
		});
		this.update(
			principal,
			{
				...plan.cluster,
				steering: { driver: 'direct', stacked: [] },
				failover: { enabled: false },
				ha: { ...plan.cluster.ha, enabled: false },
			},
			{ turningOff: true },
		);
		this.ctx.audit.record({
			principal,
			action: 'ha.mode.off',
			resource: 'platform',
			resourceId: 'ha',
			args: { databases: armed.map((row) => row.name), left: left.map((hold) => hold.id) },
			result: 'ok',
		});
		return {
			flags: HA_MODE_FLAGS.filter((flag) => featureEnabled(this.ctx.config, flag)),
			left,
			notes,
		};
	}

	update(principal: Principal, input: unknown, options: { turningOff?: boolean } = {}): ClusterConfig {
		if (!this.ctx.platformIam.canAdminister(principal))
			throw new CoreError(
				'forbidden',
				'Only a platform admin role signed in to the dashboard can change the cluster configuration.',
				403,
			);
		const patch = clusterConfigUpdateSchema.safeParse(input);
		if (!patch.success) throw new ValidationError('Invalid cluster configuration.', patch.error.issues);
		const current = this.get();
		// Zod fills a section's defaults even under `.partial()`, so `{ failover: { enabled: true } }`
		// parses with every other failover key at its default. Merge only the keys the caller sent,
		// or saving one setting would silently reset its neighbours.
		const raw = input as Record<string, Record<string, unknown> | undefined>;
		const sent = <K extends keyof ClusterConfig>(section: K): Partial<ClusterConfig[K]> => {
			const parsed = (patch.data[section] ?? {}) as Record<string, unknown>;
			const keys = Object.keys(raw[section] ?? {});
			return Object.fromEntries(keys.filter((key) => key in parsed).map((key) => [key, parsed[key]])) as Partial<
				ClusterConfig[K]
			>;
		};
		assertRegionWrites(this.ctx.config, [
			{ field: 'cluster.replicas.spread', value: sent('replicas').spread, current: current.replicas.spread },
		]);
		const sentHa = sent('ha');
		const nextPlanes: HaPlanes = sentHa.planes
			? { ...current.ha.planes, ...sentHa.planes }
			: sentHa.profile !== undefined
				? sentHa.profile === 'single'
					? { workloads: 'single', agent: 'standard', controlPlane: 'single' }
					: { workloads: sentHa.profile, agent: 'ha', controlPlane: current.ha.planes.controlPlane }
				: current.ha.planes;
		const nextProfile = sentHa.planes ? profileFromHaPlanes(nextPlanes) : (sentHa.profile ?? current.ha.profile);
		// Applying an HA profile or plane is an HA action, so it turns HA mode on with it (D519).
		const appliesHa =
			nextProfile !== 'single' ||
			nextPlanes.workloads !== 'single' ||
			nextPlanes.agent !== 'standard' ||
			nextPlanes.controlPlane !== 'single';
		// The raw JSON editor sends the whole document back, `ha.enabled` included: echoing the
		// derived value unchanged is not a choice, so it stays derived.
		const choosing = sentHa.enabled !== undefined && !(this.#chosen === null && sentHa.enabled === current.ha.enabled);
		const nextChosen: boolean | null = choosing
			? sentHa.enabled!
			: appliesHa && (sentHa.profile !== undefined || sentHa.planes !== undefined)
				? true
				: this.#chosen;
		const mergedHa = {
			...current.ha,
			...sentHa,
			enabled: nextChosen === true,
			profile: nextProfile,
			planes: nextPlanes,
			...(sentHa.appliedByPlane !== undefined
				? { appliedByPlane: { ...current.ha.appliedByPlane, ...sentHa.appliedByPlane } }
				: {}),
		};
		const merged = clusterConfigSchema.safeParse({
			...current,
			overlay: { ...current.overlay, ...sent('overlay') },
			endpoints: { ...current.endpoints, ...sent('endpoints') },
			replicas: { ...current.replicas, ...sent('replicas') },
			database: { ...current.database, ...sent('database') },
			storage: { ...current.storage, ...sent('storage') },
			controlPlane: { ...current.controlPlane, ...sent('controlPlane') },
			failover: { ...current.failover, ...sent('failover') },
			scheduling: { ...current.scheduling, ...sent('scheduling') },
			updates: { ...current.updates, ...sent('updates') },
			ingress: { ...current.ingress, ...sent('ingress') },
			steering: { ...current.steering, ...sent('steering') },
			ha: mergedHa,
		});
		if (!merged.success) throw new ValidationError('Invalid cluster configuration.', merged.error.issues);
		// The HA profile is refusal-first (HA-PLAN H27/H28): it cannot be asserted while a
		// platform dependency still lives on one node. Existing `ha` installs may keep saving
		// unrelated settings even if a dependency later regresses; the preflight reports that.
		if (merged.data.ha.profile !== 'single' && merged.data.ha.profile !== current.ha.profile) {
			const blockers = haBlockers(this.ctx, merged.data.ha.profile);
			if (blockers.length > 0)
				throw new ValidationError(
					`The ${merged.data.ha.profile} profile is refused: ${blockers
						.map((blocker) => `${blocker.title}. ${blocker.fix ?? ''}`.trim())
						.join(' ')}`,
				);
		}
		// HA mode can hide HA, never running HA: turning it off is refused while anything holds it on.
		// `turnHaModeOff` takes the rest down itself (the flags after this write, by a restart).
		const holds = this.#holds(merged.data);
		if (sentHa.enabled === false && holds.length > 0 && !options.turningOff)
			throw new ValidationError(
				`HA mode cannot be turned off here while high availability is in use (${holds.map((hold) => hold.title).join('; ')}). Turn it off with the HA mode switch on System → Server networking, which turns each of these off.`,
			);
		merged.data.ha.enabled = nextChosen === true || holds.length > 0;
		if (merged.data.endpoints.portMin >= merged.data.endpoints.portMax)
			throw new ValidationError('The endpoint port range must have min < max.');
		const { driver, stacked } = merged.data.steering;
		if (stacked.includes('direct')) throw new ValidationError('direct cannot be stacked: it means no steering.');
		if (new Set(stacked).size !== stacked.length) throw new ValidationError('A stacked steering driver can appear only once.');
		if (stacked.includes(driver)) throw new ValidationError(`The steering driver ${driver} cannot also be stacked.`);
		// The endpoint allocator must never hand out another platform range (HA-PLAN F2).
		const { portMin, portMax } = merged.data.endpoints;
		const clash = [...PLATFORM_HOST_PORTS, ...RESERVED_LATER_HOST_PORTS].find(
			(range) => range.owner !== 'service endpoints' && range.min <= portMax && portMin <= range.max,
		);
		if (clash)
			throw new ValidationError(
				`The endpoint port range ${portMin}–${portMax} overlaps ${clash.owner} (${clash.min}–${clash.max}).`,
			);
		this.ctx.sqlite.run(
			'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
			[CLUSTER_CONFIG_KEY, JSON.stringify(storedConfig(merged.data, nextChosen)), this.ctx.now()],
		);
		this.#cache = merged.data;
		this.#chosen = nextChosen;
		// The edge's health-check interval is in every replicated route: re-render desired state.
		// Ingress settings are in the edge's desired state too (listeners, PROXY, health port).
		if (
			merged.data.replicas.healthIntervalSeconds !== current.replicas.healthIntervalSeconds ||
			JSON.stringify(merged.data.ingress) !== JSON.stringify(current.ingress)
		)
			this.ctx.projects.bump();
		// Every node's peer list and names come from the overlay section (CLUSTERING §4.1, §4.7).
		if (JSON.stringify(merged.data.overlay) !== JSON.stringify(current.overlay)) {
			this.ctx.nodes.bump();
			// Entering mesh mode seeds the pairs now; leaving it clears them, rather than at the next heartbeat.
			if (merged.data.overlay.mode !== current.overlay.mode) this.ctx.overlayMesh.evaluate(this.ctx.now(), true);
		}
		this.ctx.audit.record({
			principal,
			action: 'platform.cluster_config',
			resource: 'platform',
			resourceId: 'cluster',
			args: patch.data as ClusterConfigUpdate,
			result: 'ok',
		});
		return merged.data;
	}
}

/** What is written: the effective HA mode is derived on read, so only an explicit choice is stored. */
function storedConfig(config: ClusterConfig, chosen: boolean | null): unknown {
	const { enabled: _effective, ...ha } = config.ha;
	return { ...config, ha: chosen === null ? ha : { ...ha, enabled: chosen } };
}
