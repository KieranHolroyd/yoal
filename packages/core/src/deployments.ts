import { and, desc, eq, inArray, isNotNull, isNull, lt, lte, ne, or } from 'drizzle-orm';
import { builds, configSnapshots, deployments, environments, gitSources, nodes, projects, releases } from '@yoal/db';
import {
	envScopeFor,
	type DeploymentChangePreview,
	type DeploymentChangeSide,
	type EnvScope,
	checkSlug,
	paginate,
	contentUrl,
	parseImageReference,
	workloadSpecSchema,
	type BuildView,
	type ComposeSpec,
	type Principal,
	type WorkloadIngress,
	type WorkloadSpec,
} from '@yoal/contracts';
import { entriesFromFiles, type FileEntry } from './artifact.ts';
import { assertComposeSupported, parseComposeDocument } from './compose.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, NotFoundError, SupersededError, ValidationError } from './errors.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import { resolveImageDigest } from './oci-client.ts';
import type { PreparedRelease } from './releases.ts';
import { effectiveRuntime, storedRuntime } from './runtime-tier.ts';
import { newId, parseJson, shortId } from './util.ts';
import { pageCursor } from './pagination.ts';
import type { ParsedConfig } from '@yoal/site-config';
import type { ProjectRow } from './projects.ts';
import type { EnvironmentRow } from './environments.ts';

export interface DeploymentView {
	id: string;
	shortId: string;
	projectId: string;
	projectSlug: string;
	status: string;
	runtime: string;
	release: { sha256: string; sizeBytes: number; fileCount: number; precompressed: boolean };
	/** Environment the deployment was created in (legacy v1 rows read as production). */
	environmentId: string | null;
	environmentSlug: string;
	environmentName: string;
	/** Canonical host for this deployment: production if it follows production, else its environment. */
	host: string;
	previewUrl: string;
	/** URL this deployment serves at its environment's pointer (production URL for production). */
	productionUrl: string;
	isProduction: boolean;
	pinned: boolean;
	message: string | null;
	/** Whose variable overrides it was created with (D384): `production`, `preview` or `env:<slug>`. */
	envScope: string | null;
	createdAt: string;
	activatedAt: string | null;
}

/** A host serving a deployment right now, besides its own immutable preview host. */
export interface DeploymentHostView {
	host: string;
	url: string;
	environmentSlug: string;
	environmentName: string;
	isProduction: boolean;
}

/**
 * Everything the deployment detail page shows about one deployment. Env and secret values never
 * appear here: only the names captured in the snapshot.
 */
export interface DeploymentDetailView extends DeploymentView {
	previewHost: string;
	/** Environment hosts whose pointer is this deployment. Empty when only the preview serves it. */
	serving: DeploymentHostView[];
	node: { id: string; name: string } | null;
	createdBy: { id: string; name: string | null; email: string | null };
	/** When this deployment last became production; null if it never did. */
	promotedAt: string | null;
	/** Runtime spec snapshot for process/container deployments (rollback restores it, D17). */
	spec: {
		command: string[] | null;
		image: string | null;
		port: number;
		memoryMb: number;
		cpus: number;
		replicas: number;
		ingress: WorkloadIngress;
		healthPath: string;
		/**
		 * Functions (D110): what the deploy resolved. Binding names and kinds only; a text or JSON
		 * binding's value is config, but the detail view has no need to repeat it.
		 */
		function: {
			main: string;
			moduleCount: number;
			compatibilityDate: string;
			compatibilityFlags: string[];
			bindings: Array<{ name: string; type: string }>;
			crons: string[];
			idleStopSeconds: number;
			workerdVersion: string;
		} | null;
	} | null;
	config: {
		envNames: string[];
		secretNames: string[];
		redirects: number;
		headerRules: number;
		spa: boolean;
		cleanUrls: boolean;
	};
	/** The git build that produced this deployment; null for CLI/API uploads or without `build:read`. */
	build: BuildView | null;
}

type DeploymentOptions = {
	promote?: boolean;
	message?: string;
	environment?: string;
	/** Set by `deployEntries` only: the digest the container image resolved to (R1). */
	imageDigest?: string;
	/** Set by `deployEntries` only: the compose stack with each service pinned to its digest. */
	compose?: ComposeSpec;
	/** The deploy's place in its project's order, taken before its first await (latest wins). */
	ticket?: number;
};
type EnvironmentLike = Pick<EnvironmentRow, 'slug' | 'isProduction' | 'name'>;

/** The one file of an image deploy's release: names the image, for the deployment record. */
export const IMAGE_MARKER_PATH = 'yoal-image.json';
/** The one file of a compose deploy's release: the normalised stack, for the deployment record. */
export const COMPOSE_MARKER_PATH = 'yoal-compose.json';

/** Release + config snapshot; immutable, preview URL always, production pointer moved explicitly (D13, D17). */
export class DeploymentService {
	constructor(private readonly ctx: CoreContext) {}

	/**
	 * Latest wins. Every deploy takes a ticket the moment it starts, before anything awaits; the
	 * ticket of the last one that changed what a project runs is kept per project. A deploy that
	 * started before one that already landed (or before a promote or rollback) is refused when it
	 * finishes, instead of replacing the newer version with an older one. Concurrent deploys finish
	 * in any order (registry lookups, release uploads), so without this the slowest one would win.
	 * In-process only: deploys are served by the one active control plane.
	 */
	private deployTickets = 0;
	private readonly landedTickets = new Map<string, number>();

	private takeTicket(): number {
		this.deployTickets += 1;
		return this.deployTickets;
	}

	private assertLatest(project: ProjectRow, ticket: number): void {
		if ((this.landedTickets.get(project.id) ?? 0) > ticket)
			throw new SupersededError(
				`A newer deployment of "${project.slug}" started after this one and has already landed, so this one was not applied. Only the latest deploy runs.`,
			);
	}

	private markLanded(projectId: string, ticket: number): void {
		if (ticket > (this.landedTickets.get(projectId) ?? 0)) this.landedTickets.set(projectId, ticket);
	}

	private contentDomain(): string {
		return this.ctx.config.contentDomain;
	}

	/**
	 * The digest a container project's image tag points at now (R1). Null for every other runtime,
	 * for runners (they follow `Pull=newer` on purpose, D91), for `localhost/` images that exist only
	 * in a node's store, and when the registry cannot be asked: then the deploy runs the tag, exactly
	 * as before pinning, and the dashboard shows it as not pinned.
	 */
	private async resolveImagePin(project: ProjectRow): Promise<string | undefined> {
		if (effectiveRuntime(project) !== 'container') return undefined;
		let spec: WorkloadSpec | null;
		try {
			spec = this.ctx.workloads.projectSpec(project);
		} catch {
			return undefined;
		}
		if (!spec?.image || spec.runner) return undefined;
		return this.pinImage(project, spec.image);
	}

	/**
	 * The digest one image reference points at now, or undefined when it runs by tag: a
	 * `localhost/` image, unit tests without a transport, or a registry that cannot be asked.
	 */
	private async pinImage(project: ProjectRow, image: string, label = image): Promise<string | undefined> {
		const parsed = parseImageReference(image);
		if (!parsed || parsed.registry === 'localhost') return undefined;
		if (parsed.digest) return parsed.digest;
		// Unit tests never reach a real registry unless they inject a transport.
		const transport = this.ctx.config.registryFetch ?? (process.env.NODE_ENV === 'test' ? null : fetch);
		if (!transport) return undefined;
		try {
			const bearerToken = this.ctx.registry.bearerForImage(project.orgId, image);
			return await resolveImageDigest(image, {
				fetch: transport,
				...(bearerToken
					? { bearerToken }
					: { credentials: this.ctx.registryCredentials.loginForImage(project.orgId, image) }),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[deployments] ${project.slug}: running ${label} by tag, not pinned: ${message}`);
			return undefined;
		}
	}

	/**
	 * A compose stack with every service pinned to the digest its tag points at now, like a
	 * container (R1): a redeploy of a moved tag (`:latest`) runs the new image instead of whatever
	 * the node cached, and a rollback restores the exact images. Undefined for other runtimes and
	 * when no service could be pinned; a service that cannot be resolved runs by tag.
	 */
	private async resolveComposePins(project: ProjectRow): Promise<ComposeSpec | undefined> {
		if (effectiveRuntime(project) !== 'compose') return undefined;
		let compose: ComposeSpec | undefined;
		try {
			compose = this.ctx.workloads.projectSpec(project)?.compose;
		} catch {
			return undefined;
		}
		if (!compose) return undefined;
		const services = await Promise.all(
			compose.services.map(async (service) => {
				const digest = await this.pinImage(project, service.image, `${service.name} (${service.image})`);
				return digest ? { ...service, imageDigest: digest } : service;
			}),
		);
		return services.some((service) => service.imageDigest) ? { ...compose, services } : undefined;
	}

	/**
	 * Point a container project at `image` and deploy it (docs/REGISTRY.md §5.3): the spec keeps every
	 * other field, the release is a one-file marker naming the image, and the deploy pins the digest.
	 */
	async deployImage(
		principal: Principal,
		project: ProjectRow,
		input: {
			image: string;
			promote?: boolean;
			message?: string;
			environment?: string;
			/** The release's one file; defaults to `yoal-image.json` naming the image. */
			marker?: { path: string; content: Record<string, unknown> };
		},
	): Promise<DeploymentView> {
		this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
		if (effectiveRuntime(project) !== 'container')
			throw new ValidationError(`"${project.slug}" is not a container project; only containers deploy an image.`);
		const image = input.image.trim();
		if (!parseImageReference(image)) throw new ValidationError(`"${image}" is not a valid image reference.`);
		// Before the spec changes, so the order of deploys is the order their images were saved in.
		const ticket = this.takeTicket();
		const current = this.ctx.workloads.projectSpec(project);
		// The running workload changes only when this deployment lands (`create`), never before.
		this.ctx.workloads.setSpec(principal, project, { ...(current ?? { runtime: 'container' }), image } as WorkloadSpec, { live: false });
		const fresh = this.ctx.db.select().from(projects).where(eq(projects.id, project.id)).get() ?? project;
		const marker = input.marker ?? { path: IMAGE_MARKER_PATH, content: { image } };
		const data = new TextEncoder().encode(`${JSON.stringify(marker.content, null, 2)}\n`);
		return this.deployEntries(principal, fresh as ProjectRow, entriesFromFiles([{ path: marker.path, data }]), {
			promote: input.promote,
			message: input.message,
			environment: input.environment,
			ticket,
		});
	}

	/**
	 * Point a compose project at a `docker-compose.yml` and deploy it. The stack is parsed and
	 * checked before anything is stored; unsupported compose features fail the deploy instead of
	 * running a partial stack. The release is a one-file marker; the project's workload spec holds
	 * the services and routes, so a rollback restores the whole stack (docs/COMPOSE.md).
	 */
	async deployCompose(
		principal: Principal,
		project: ProjectRow,
		input: { document: string | Record<string, unknown>; promote?: boolean; message?: string; environment?: string },
	): Promise<DeploymentView> {
		this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
		if (effectiveRuntime(project) !== 'compose')
			throw new ValidationError(`"${project.slug}" is not a compose project; create it with runtime "compose".`);
		const parsed = parseComposeDocument(input.document);
		const compose = assertComposeSupported(parsed);
		// A route host is served by the content domain's wildcard certificate. A verified custom
		// domain already maps to the project (and therefore the primary route); a per-service custom
		// host needs its own domain record, which this slice does not have yet.
		const contentDomain = this.ctx.config.contentDomain.toLowerCase();
		for (const route of compose.routes) {
			if (!route.host) continue;
			const label = route.host.endsWith(`.${contentDomain}`)
				? route.host.slice(0, -(contentDomain.length + 1))
				: null;
			if (!label || label.includes('.') || !checkSlug(label).ok)
				throw new ValidationError(
					`Route host "${route.host}" is not a single label under ${contentDomain}. Per-service custom domains are not supported yet; use a project custom domain for the primary route, or a host like "${route.service}.${contentDomain}".`,
				);
			// A label under the content domain is another project's production host. Do not let a
			// compose file claim it (Caddy route order would decide which project wins).
			const clash = this.ctx.db
				.select({ id: projects.id })
				.from(projects)
				.where(and(eq(projects.slug, label), ne(projects.id, project.id), isNull(projects.deletedAt)))
				.get();
			if (clash)
				throw new ValidationError(
					`Route host "${route.host}" is already the production host of another project. Choose a different label.`,
				);
		}
		// Before the spec changes, so the order of deploys is the order their files were saved in.
		const ticket = this.takeTicket();
		const current = this.ctx.workloads.projectSpec(project);
		// The running stack changes only when this deployment lands (`create`), never before.
		this.ctx.workloads.setSpec(
			principal,
			project,
			{
				...(current ?? {}),
				runtime: 'compose',
				compose,
				// The stack's shared env/secrets stay; a compose file does not carry credentials.
				env: current?.env ?? {},
				secrets: current?.secrets ?? [],
			} as WorkloadSpec,
			{ live: false },
		);
		const fresh = this.ctx.db.select().from(projects).where(eq(projects.id, project.id)).get() ?? project;
		const marker = new TextEncoder().encode(`${JSON.stringify({ compose }, null, 2)}\n`);
		return this.deployEntries(principal, fresh as ProjectRow, entriesFromFiles([{ path: COMPOSE_MARKER_PATH, data: marker }]), {
			promote: input.promote,
			message: input.message,
			environment: input.environment,
			ticket,
		});
	}

	async deployEntries(
		principal: Principal,
		project: ProjectRow,
		entries: FileEntry[],
		options: DeploymentOptions & { precompress?: boolean } = {},
	): Promise<DeploymentView> {
		this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
		// Take a place in the project's deploy order before the first await (latest wins).
		options = { ...options, ticket: options.ticket ?? this.takeTicket() };
		// Quotas first, so a refused deploy stores nothing: over the egress quota new deploys pause
		// (docs/QUOTAS.md), and a deploy that adds a preview needs room under `previews`.
		await this.ctx.quota.assertCanCreateDeployment(project.orgId, project.id);
		this.assertPreviewRoom(project, this.resolveEnvironment(project, options.environment), options.promote ?? true);
		// Functions validate their manifest and persist the resolved spec before the release is stored
		// (D110). No-op for every other bundle.
		await this.ctx.functions.applyBundle(principal, project, entries);
		// Pin a container image to its digest before anything is stored (R1, docs/REGISTRY.md §5.1).
		const imageDigest = await this.resolveImagePin(project);
		if (imageDigest) options = { ...options, imageDigest };
		const compose = await this.resolveComposePins(project);
		if (compose) options = { ...options, compose };
		// G5: own-registry images must carry a trusted signature when the policy says so. Outside the
		// pin's fallback on purpose: `enforce` refuses the deploy instead of running the tag.
		const image = effectiveRuntime(project) === 'container' ? this.ctx.workloads.projectSpec(project)?.image : undefined;
		if (image && this.ctx.registry.isOwnImage(image)) {
			if (imageDigest) await this.ctx.registry.checkSignature(image, imageDigest);
			else if (this.ctx.registry.signaturePolicy() === 'enforce')
				throw new ValidationError(`${image} could not be pinned to a digest, so its signature cannot be checked.`);
		}
		let prepared = await this.ctx.releases.prepare(principal, entries, {
			precompress: options.precompress,
			project,
		});
		// Release GC runs concurrently and may have removed a reused release row while we awaited.
		// Re-check synchronously right before `create` (also synchronous) so nothing can slip between.
		for (let attempt = 0; attempt < 3; attempt++) {
			const stillThere = this.ctx.db.select({ id: releases.id }).from(releases).where(eq(releases.id, prepared.release.id)).get();
			if (stillThere) {
				const view = this.create(principal, project, prepared, options);
				// Keep the pinned digest in Yoal's own registry while this deployment exists (R11).
				if (options.imageDigest)
					await this.ctx.registry.pinDeployment(this.ctx.workloads.projectSpec(project)?.image, options.imageDigest, view.id);
				return view;
			}
			prepared = { ...prepared, release: await this.ctx.releases.store(principal, prepared.artifact) };
		}
		throw new ConflictError('The release was garbage-collected while deploying; please retry.');
	}

	create(
		principal: Principal,
		project: ProjectRow,
		prepared: PreparedRelease,
		options: DeploymentOptions = {},
	): DeploymentView {
		this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
		const now = this.ctx.now();
		const id = newId('dep_');
		let idShort = shortId();
		for (let i = 0; i < 5; i++) {
			const clash = this.ctx.db.select({ id: deployments.id }).from(deployments).where(eq(deployments.shortId, idShort)).get();
			if (!clash) break;
			idShort = shortId();
		}
		const environment = this.resolveEnvironment(project, options.environment);
		const runtime = effectiveRuntime(project);
		// `promote` moves the pointer for the deployment's own environment. Only production also
		// moves the project-level pointer; non-production environments never touch it.
		const promote = options.promote ?? true;
		const promoteProduction = promote && environment.isProduction;
		// D384: the deployment snapshots its environment's variables (the base plus overrides, D17).
		const envScope: EnvScope = envScopeFor(environment, promote);
		// Latest wins: an app runs one version, so a deploy that started before the last one to land
		// must not replace it. Checked and recorded synchronously, with the writes below.
		const ticket = options.ticket ?? this.takeTicket();
		if (runtime !== 'static') this.assertLatest(project, ticket);
		const planInput: Partial<WorkloadSpec> = {
			...(options.imageDigest ? { imageDigest: options.imageDigest } : {}),
			...(options.compose ? { compose: options.compose } : {}),
		};
		const workload =
			runtime === 'static'
				? null
				: this.ctx.workloads.plan(principal, project, Object.keys(planInput).length > 0 ? planInput : undefined, { envScope });
		const nodeId = workload?.nodeId ?? this.nodeForPlacement(project.placement);
		this.assertPreviewRoom(project, environment, promote);
		const row: typeof deployments.$inferInsert = {
			id,
			orgId: project.orgId,
			projectId: project.id,
			releaseId: prepared.release.id,
			configSnapshotId: prepared.snapshotId,
			shortId: idShort,
			environmentId: environment.id,
			runtime: storedRuntime(runtime),
			runtimeName: runtime,
			workloadJson: workload ? JSON.stringify(workload.spec) : null,
			status: 'active',
			previewHost: `${project.slug}--${idShort}.${this.contentDomain()}`,
			pinned: false,
			message: options.message ?? null,
			nodeId,
			createdBy: principal.userId,
			createdAt: now,
			activatedAt: now,
			promotedAt: promoteProduction ? now : null,
			// Static sites have no workload variables; their scope is still recorded for the views.
			envScope,
		};
		this.ctx.audit.wrap(
			{
				principal,
				action: 'deployment.create',
				resource: 'deployment',
				resourceId: id,
				args: {
					project: project.slug,
					sha256: prepared.release.sha256,
					promote,
					environment: environment.slug,
				},
			},
			() => {
				this.ctx.db.insert(deployments).values(row).run();
				if (workload) {
					this.ctx.workloads.record(project, id, workload);
					this.markLanded(project.id, ticket);
				}
				if (promote) {
					if (promoteProduction)
						this.ctx.db
							.update(projects)
							.set({ productionDeploymentId: id, updatedAt: now })
							.where(eq(projects.id, project.id))
							.run();
					this.ctx.environments.setDeployment(environment, id);
				}
				this.ctx.db
					.update(projects)
					.set({ siteConfigJson: JSON.stringify(prepared.config), updatedAt: now })
					.where(eq(projects.id, project.id))
					.run();
				this.ctx.projects.bump(project.orgId);
			},
		);
		this.retention(project);
		this.ctx.events.emitDeployment(project.orgId, project.id, 'created', {
			project: project.slug,
			deploymentId: id,
			shortId: idShort,
			environment: environment.slug,
			production: promoteProduction,
			previewUrl: contentUrl(this.ctx.config.platformOrigin, row.previewHost),
			message: row.message ?? null,
		});
		return this.view(row as typeof deployments.$inferSelect, project, promoteProduction);
	}

	private nodeForPlacement(placement: string): string | null {
		if (this.ctx.config.edgeNodeId) {
			if (placement === 'edge' || placement === 'auto') return this.ctx.config.edgeNodeId;
			return placement;
		}
		const edge = this.ctx.sqlite
			.query<{ id: string }, []>("SELECT id FROM nodes WHERE mode = 'edge' ORDER BY created_at ASC LIMIT 1")
			.get();
		if (placement === 'edge' || placement === 'auto') return edge?.id ?? null;
		return placement;
	}

	view(row: typeof deployments.$inferSelect, project: ProjectRow, isProduction?: boolean): DeploymentView {
		const release = this.ctx.db.select().from(releases).where(eq(releases.id, row.releaseId)).get();
		const environment = this.environmentOf(row);
		return this.buildView(row, project, release, environment, isProduction);
	}

	private buildView(
		row: Pick<
			typeof deployments.$inferSelect,
			| 'id'
			| 'shortId'
			| 'status'
			| 'runtime'
			| 'runtimeName'
			| 'environmentId'
			| 'previewHost'
			| 'pinned'
			| 'message'
			| 'envScope'
			| 'createdAt'
			| 'activatedAt'
		>,
		project: ProjectRow,
		release: { sha256: string; sizeBytes: number; fileCount: number; precompressed: boolean } | null | undefined,
		environment: EnvironmentLike,
		isProduction?: boolean,
	): DeploymentView {
		const production = isProduction ?? project.productionDeploymentId === row.id;
		// A deployment that serves production uses the project host; otherwise the environment host.
		const host = production
			? `${project.slug}.${this.contentDomain()}`
			: this.ctx.environments.hostFor(project, environment);
		return {
			id: row.id,
			shortId: row.shortId,
			projectId: project.id,
			projectSlug: project.slug,
			status: row.status,
			runtime: effectiveRuntime(row),
			release: {
				sha256: release?.sha256 ?? '',
				sizeBytes: release?.sizeBytes ?? 0,
				fileCount: release?.fileCount ?? 0,
				precompressed: release?.precompressed ?? false,
			},
			environmentId: row.environmentId,
			environmentSlug: environment.slug,
			environmentName: environment.name,
			host,
			previewUrl: contentUrl(this.ctx.config.platformOrigin, row.previewHost),
			productionUrl: contentUrl(this.ctx.config.platformOrigin, host),
			isProduction: production,
			pinned: row.pinned,
			message: row.message,
			envScope: row.envScope ?? null,
			createdAt: new Date(row.createdAt).toISOString(),
			activatedAt: row.activatedAt ? new Date(row.activatedAt).toISOString() : null,
		};
	}

	private environmentOf(row: Pick<typeof deployments.$inferSelect, 'environmentId'>): EnvironmentLike {
		if (!row.environmentId) return { slug: 'production', isProduction: true, name: 'Production' };
		const stored = this.ctx.db.select().from(environments).where(eq(environments.id, row.environmentId)).get();
		return stored ?? { slug: 'production', isProduction: true, name: 'Production' };
	}

	/** `undefined`/`production` resolves to the built-in production environment. */
	/**
	 * A deploy adds a preview when it moves no pointer (`promote: false`), or when it moves a
	 * non-production environment off a deployment that was never production. A production promote
	 * adds none: the deployment it replaces is rollback history, bounded by retention instead.
	 */
	private assertPreviewRoom(project: ProjectRow, environment: EnvironmentRow, promote: boolean): void {
		const addsPreview = !promote
			? true
			: !environment.isProduction &&
				environment.deploymentId !== null &&
				this.ctx.quota.becomesPreviewWhenUnpointed(environment.deploymentId, environment.id);
		if (addsPreview) this.ctx.quota.assertCanCreatePreview(project.orgId, project.id);
	}

	private resolveEnvironment(project: ProjectRow, slug?: string): EnvironmentRow {
		const production = this.ctx.environments.ensureProduction(project);
		if (!slug || slug === production.slug) return production;
		return this.ctx.environments.requireRow(project, slug);
	}

	list(principal: Principal, project: ProjectRow, options: { limit?: number } = {}): DeploymentView[] {
		return this.page(principal, project, options).deployments;
	}

	/**
	 * Newest first, one page at a time (docs/API.md §Pagination, D341). The cursor is the last
	 * row's `(createdAt, id)`, so a page stays stable while new deployments arrive.
	 */
	page(
		principal: Principal,
		project: ProjectRow,
		options: { limit?: number; cursor?: string | null } = {},
	): { deployments: DeploymentView[]; nextCursor: string | null } {
		this.ctx.iam.require(principal, 'deployment:read', { type: 'project', id: project.id });
		const limit = Math.max(1, Math.min(Math.floor(Number(options.limit ?? 50)) || 50, 200));
		const after = pageCursor('deployments', options.cursor, 2);
		const rows = this.ctx.db
			.select({
				deployment: deployments,
				release: {
					sha256: releases.sha256,
					sizeBytes: releases.sizeBytes,
					fileCount: releases.fileCount,
					precompressed: releases.precompressed,
				},
				environment: {
					slug: environments.slug,
					isProduction: environments.isProduction,
					name: environments.name,
				},
			})
			.from(deployments)
			.leftJoin(releases, eq(releases.id, deployments.releaseId))
			.leftJoin(environments, eq(environments.id, deployments.environmentId))
			.where(
				and(
					eq(deployments.projectId, project.id),
					ne(deployments.status, 'deleted'),
					after
						? or(
								lt(deployments.createdAt, Number(after[0])),
								and(eq(deployments.createdAt, Number(after[0])), lt(deployments.id, String(after[1]))),
							)
						: undefined,
				),
			)
			.orderBy(desc(deployments.createdAt), desc(deployments.id))
			.limit(limit + 1)
			.all();
		const page = paginate(rows, limit, 'deployments', (row) => [row.deployment.createdAt, row.deployment.id]);
		return {
			deployments: page.items.map(({ deployment, release, environment }) =>
				this.buildView(
					deployment,
					project,
					release,
					deployment.environmentId && environment ? environment : { slug: 'production', isProduction: true, name: 'Production' },
				),
			),
			nextCursor: page.nextCursor,
		};
	}

	/**
	 * Batched latest deployments across many projects in one org. Applies the exact same per-project
	 * `deployment:read` IAM check as calling `list()` per project, skipping projects the principal
	 * cannot read (or that are deleted / outside the org).
	 */
	listForProjects(
		principal: Principal,
		projectIds: readonly string[],
		options: { perProject?: number; limit?: number } = {},
	): DeploymentView[] {
		const uniqueIds = [...new Set(projectIds)];
		if (uniqueIds.length === 0) return [];
		const perProject = Math.max(1, Math.min(options.perProject ?? 50, 200));
		const limit = options.limit !== undefined ? Math.max(1, options.limit) : null;

		const projectRows: ProjectRow[] = [];
		for (let i = 0; i < uniqueIds.length; i += 400) {
			const chunk = uniqueIds.slice(i, i + 400);
			projectRows.push(
				...(this.ctx.db
					.select()
					.from(projects)
					.where(and(eq(projects.orgId, principal.orgId), isNull(projects.deletedAt), inArray(projects.id, chunk)))
					.all() as ProjectRow[]),
			);
		}
		const allowedProjects = this.ctx.iam.filterAllowed(principal, 'deployment:read', projectRows, (project) => ({
			type: 'project',
			id: project.id,
		}));
		if (allowedProjects.length === 0) return [];

		const projectById = new Map(allowedProjects.map((project) => [project.id, project]));
		const allowedIds = allowedProjects.map((project) => project.id);

		interface JoinedDeploymentRow {
			id: string;
			project_id: string;
			short_id: string;
			status: typeof deployments.$inferSelect.status;
			runtime: typeof deployments.$inferSelect.runtime;
			runtime_name: typeof deployments.$inferSelect.runtimeName;
			environment_id: string | null;
			preview_host: string;
			pinned: number;
			message: string | null;
			env_scope: string | null;
			created_at: number;
			activated_at: number | null;
			rel_sha256: string | null;
			rel_size_bytes: number | null;
			rel_file_count: number | null;
			rel_precompressed: number | null;
			env_slug: string | null;
			env_is_production: number | null;
			env_name: string | null;
		}

		const collected: Array<{ createdAt: number; view: DeploymentView }> = [];
		const singleChunk = allowedIds.length <= 400;
		for (let i = 0; i < allowedIds.length; i += 400) {
			const chunk = allowedIds.slice(i, i + 400);
			const placeholders = chunk.map(() => '?').join(', ');
			const limitClause = singleChunk && limit !== null ? ' LIMIT ?' : '';
			const sqlText = `
				WITH ranked AS (
					SELECT id, project_id, release_id, short_id, status, runtime, runtime_name,
					       environment_id, preview_host, pinned, message, env_scope, created_at, activated_at,
					       ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY created_at DESC) AS _rn
					FROM deployments
					WHERE project_id IN (${placeholders}) AND status != 'deleted'
				)
				SELECT d.id, d.project_id, d.short_id, d.status, d.runtime, d.runtime_name,
				       d.environment_id, d.preview_host, d.pinned, d.message, d.env_scope, d.created_at, d.activated_at,
				       r.sha256 AS rel_sha256, r.size_bytes AS rel_size_bytes,
				       r.file_count AS rel_file_count, r.precompressed AS rel_precompressed,
				       e.slug AS env_slug, e.is_production AS env_is_production, e.name AS env_name
				FROM ranked d
				LEFT JOIN releases r ON r.id = d.release_id
				LEFT JOIN environments e ON e.id = d.environment_id
				WHERE d._rn <= ?
				ORDER BY d.created_at DESC${limitClause}
			`;
			const params: Array<string | number> = [...chunk, perProject];
			if (singleChunk && limit !== null) params.push(limit);
			const rows = this.ctx.sqlite.query<JoinedDeploymentRow, Array<string | number>>(sqlText).all(...params);
			for (const row of rows) {
				const project = projectById.get(row.project_id);
				if (!project) continue;
				const release =
					row.rel_sha256 !== null
						? {
								sha256: row.rel_sha256,
								sizeBytes: row.rel_size_bytes ?? 0,
								fileCount: row.rel_file_count ?? 0,
								precompressed: Boolean(row.rel_precompressed),
							}
						: null;
				const environment: EnvironmentLike =
					row.environment_id && row.env_slug !== null
						? {
								slug: row.env_slug,
								isProduction: Boolean(row.env_is_production),
								name: row.env_name ?? 'Production',
							}
						: { slug: 'production', isProduction: true, name: 'Production' };
				collected.push({
					createdAt: row.created_at,
					view: this.buildView(
						{
							id: row.id,
							shortId: row.short_id,
							status: row.status,
							runtime: row.runtime,
							runtimeName: row.runtime_name,
							environmentId: row.environment_id,
							previewHost: row.preview_host,
							pinned: Boolean(row.pinned),
							message: row.message,
							envScope: row.env_scope,
							createdAt: row.created_at,
							activatedAt: row.activated_at,
						},
						project,
						release,
						environment,
					),
				});
			}
		}
		if (!singleChunk) collected.sort((a, b) => b.createdAt - a.createdAt);
		const sliced = limit !== null && !singleChunk ? collected.slice(0, limit) : collected;
		return sliced.map((entry) => entry.view);
	}

	get(principal: Principal, project: ProjectRow, idOrShort: string): DeploymentView {
		const row = this.ctx.db
			.select()
			.from(deployments)
			.where(and(eq(deployments.projectId, project.id), eq(deployments.id, idOrShort)))
			.get() ??
			this.ctx.db
				.select()
				.from(deployments)
				.where(and(eq(deployments.projectId, project.id), eq(deployments.shortId, idOrShort)))
				.get();
		if (!row || row.status === 'deleted') throw new NotFoundError('Deployment');
		this.ctx.iam.require(principal, 'deployment:read', {
			type: 'deployment',
			id: row.id,
			projectId: project.id,
			environmentId: row.environmentId ?? undefined,
		});
		return this.view(row, project);
	}

	/** One deployment with its snapshot, provenance and the hosts serving it (the detail page). */
	detail(principal: Principal, project: ProjectRow, idOrShort: string): DeploymentDetailView {
		const view = this.get(principal, project, idOrShort);
		const row = this.ctx.db.select().from(deployments).where(eq(deployments.id, view.id)).get()!;

		const serving: DeploymentHostView[] = this.ctx.db
			.select()
			.from(environments)
			.where(and(eq(environments.projectId, project.id), eq(environments.deploymentId, row.id)))
			.all()
			.map((environment) => {
				const host = this.ctx.environments.hostFor(project, environment);
				return {
					host,
					url: contentUrl(this.ctx.config.platformOrigin, host),
					environmentSlug: environment.slug,
					environmentName: environment.name,
					isProduction: environment.isProduction,
				};
			});
		// Legacy projects keep the production pointer on the project row only.
		if (view.isProduction && !serving.some((item) => item.isProduction)) {
			const host = `${project.slug}.${this.contentDomain()}`;
			serving.unshift({
				host,
				url: contentUrl(this.ctx.config.platformOrigin, host),
				environmentSlug: 'production',
				environmentName: 'Production',
				isProduction: true,
			});
		}

		const node = row.nodeId
			? (this.ctx.db.select({ id: nodes.id, name: nodes.name }).from(nodes).where(eq(nodes.id, row.nodeId)).get() ?? {
					id: row.nodeId,
					name: row.nodeId,
				})
			: null;

		let creator: { name: string | null; email: string | null } | null = null;
		try {
			creator = this.ctx.sqlite
				.query<{ name: string | null; email: string | null }, [string]>('SELECT name, email FROM user WHERE id = ?')
				.get(row.createdBy);
		} catch {
			// Auth tables live outside the core schema; a bare test database has none.
		}

		const parsedSpec = row.workloadJson
			? workloadSpecSchema.safeParse(parseJson<unknown>(row.workloadJson, null))
			: null;
		const spec = parsedSpec?.success
			? {
					command: parsedSpec.data.command ?? null,
					image: parsedSpec.data.image ?? null,
					port: parsedSpec.data.port,
					memoryMb: parsedSpec.data.memoryMb,
					cpus: parsedSpec.data.cpus,
					replicas: parsedSpec.data.replicas,
					ingress: parsedSpec.data.ingress,
					healthPath: parsedSpec.data.healthPath,
					function: parsedSpec.data.function
						? {
								main: parsedSpec.data.function.main,
								moduleCount: parsedSpec.data.function.modules.length,
								compatibilityDate: parsedSpec.data.function.compatibilityDate,
								compatibilityFlags: parsedSpec.data.function.compatibilityFlags,
								bindings: parsedSpec.data.function.bindings.map((binding) => ({
									name: binding.name,
									type: binding.type,
								})),
								crons: parsedSpec.data.function.triggers.crons,
								idleStopSeconds: parsedSpec.data.function.idleStopSeconds,
								workerdVersion: parsedSpec.data.function.workerdVersion,
							}
						: null,
				}
			: null;

		const snapshot = this.ctx.db
			.select()
			.from(configSnapshots)
			.where(eq(configSnapshots.id, row.configSnapshotId))
			.get();
		const site = parseSnapshot(snapshot?.siteConfigJson);
		const env = parseJson<Record<string, unknown>>(snapshot?.envJson, {});
		const secretRefs = parseJson<Array<{ name?: unknown }>>(snapshot?.secretRefsJson, []);
		// The runtime spec carries its own env/secret refs; prefer whichever the deploy recorded.
		const envNames = new Set([
			...Object.keys(env),
			...(parsedSpec?.success ? Object.keys(parsedSpec.data.env) : []),
		]);
		const secretNames = new Set([
			...secretRefs.map((ref) => (typeof ref.name === 'string' ? ref.name : '')).filter(Boolean),
			...(parsedSpec?.success ? parsedSpec.data.secrets.map((ref) => ref.name) : []),
		]);

		let build: BuildView | null = null;
		if (
			this.ctx.iam.can(principal, 'build:read', {
				type: 'deployment',
				id: row.id,
				projectId: project.id,
				environmentId: row.environmentId ?? undefined,
			})
		) {
			const buildRow = this.ctx.db
				.select({ id: builds.id })
				.from(builds)
				.where(and(eq(builds.projectId, project.id), eq(builds.deploymentId, row.id)))
				.orderBy(desc(builds.createdAt))
				.get();
			if (buildRow) build = this.ctx.builds.get(principal, project, buildRow.id);
		}

		return {
			...view,
			previewHost: row.previewHost,
			serving,
			node,
			createdBy: { id: row.createdBy, name: creator?.name ?? null, email: creator?.email ?? null },
			promotedAt: row.promotedAt ? new Date(row.promotedAt).toISOString() : null,
			spec,
			config: {
				envNames: [...envNames].sort(),
				secretNames: [...secretNames].sort(),
				redirects: site.redirects.length,
				headerRules: site.headers.length,
				spa: site.config.spa,
				cleanUrls: site.config.cleanUrls,
			},
			build,
		};
	}

	/**
	 * Point an environment at an existing deployment. Production is byte-for-byte the v1 behaviour:
	 * `promotedAt` records production history so rollback can walk it. Non-production environments
	 * only move their own pointer and never touch the project's production pointer.
	 */
	async promote(
		principal: Principal,
		project: ProjectRow,
		idOrShort: string,
		environmentSlug?: string,
	): Promise<DeploymentView> {
		const row = this.requireRow(project, idOrShort);
		this.ctx.iam.require(principal, 'deployment:promote', {
			type: 'deployment',
			id: row.id,
			projectId: project.id,
			environmentId: row.environmentId ?? undefined,
		});
		if (row.status !== 'active') throw new ConflictError('Only active deployments can be promoted.');
		const environment = this.resolveEnvironment(project, environmentSlug);
		const now = this.ctx.now();
		// D380: promoting a deployment older than the one the environment serves is a rollback in
		// all but name; the audit row says so, with where it came from.
		const fromId = environment.isProduction ? project.productionDeploymentId : environment.deploymentId;
		const from = fromId && fromId !== row.id ? this.ctx.db.select().from(deployments).where(eq(deployments.id, fromId)).get() : undefined;
		const backwards = Boolean(from && from.createdAt > row.createdAt);
		await this.ctx.audit.wrap(
			{
				principal,
				action: 'deployment.promote',
				resource: 'deployment',
				resourceId: row.id,
				args: {
					project: project.slug,
					environment: environment.slug,
					...(fromId && fromId !== row.id ? { from: fromId } : {}),
					...(backwards ? { rollback: true } : {}),
				},
			},
			() => {
				if (!environment.isProduction) {
					this.ctx.environments.setDeployment(environment, row.id);
					this.ctx.projects.bump(project.orgId);
					return;
				}
				this.ctx.db.update(deployments).set({ promotedAt: now }).where(eq(deployments.id, row.id)).run();
				this.setProduction(project, row.id, now);
			},
		);
		this.retention(project);
		this.ctx.events.emitDeployment(project.orgId, project.id, 'promoted', {
			project: project.slug,
			deploymentId: row.id,
			shortId: row.shortId,
			environment: environment.slug,
			production: environment.isProduction,
			rollback: backwards,
			...(fromId && fromId !== row.id ? { from: fromId } : {}),
		});
		return environment.isProduction
			? this.view({ ...row, promotedAt: now }, { ...project, productionDeploymentId: row.id })
			: this.view(row, project);
	}

	/**
	 * Move production back to the deployment that was live before the current one (promotion
	 * history, never a preview that was never promoted). The target keeps its original
	 * `promotedAt`, so repeated rollbacks keep walking back instead of toggling between two.
	 */
	async rollback(principal: Principal, project: ProjectRow, environmentSlug?: string): Promise<DeploymentView> {
		const environment = this.resolveEnvironment(project, environmentSlug);
		this.ctx.iam.require(principal, 'deployment:rollback', {
			type: 'environment',
			id: environment.id,
			projectId: project.id,
		});
		if (!environment.isProduction) return this.rollbackEnvironment(principal, project, environment);
		const previous = this.previouslyPromoted(project);
		if (!previous)
			throw new ConflictError(
				'No earlier production deployment to roll back to. Promote a specific deployment instead.',
			);
		await this.ctx.audit.wrap(
			{
				principal,
				action: 'deployment.rollback',
				resource: 'deployment',
				resourceId: previous.id,
				args: { project: project.slug, from: project.productionDeploymentId },
			},
			() => this.setProduction(project, previous.id, this.ctx.now()),
		);
		this.retention({ ...project, productionDeploymentId: previous.id });
		this.ctx.events.emitDeployment(project.orgId, project.id, 'promoted', {
			project: project.slug,
			deploymentId: previous.id,
			shortId: previous.shortId,
			environment: environment.slug,
			production: true,
			rollback: true,
			from: project.productionDeploymentId,
		});
		return this.view(previous, { ...project, productionDeploymentId: previous.id });
	}

	/**
	 * The deployment `rollback` would move an environment to, without moving it (D380): the dialog
	 * names it before anyone confirms. Null when there is nothing to roll back to.
	 */
	rollbackTarget(principal: Principal, project: ProjectRow, environmentSlug?: string): DeploymentView | null {
		const environment = this.resolveEnvironment(project, environmentSlug);
		this.ctx.iam.require(principal, 'deployment:read', { type: 'project', id: project.id });
		const previous = environment.isProduction
			? this.previouslyPromoted(project)
			: this.previousInEnvironment(project, environment);
		return previous ? this.view(previous, project) : null;
	}

	/**
	 * What pointing an environment at `idOrShort` changes (D380): the commit range, the runtime spec
	 * fields and the variable names that differ. Values are never compared out loud: a changed
	 * variable is reported by name only, and secrets by name.
	 */
	changePreview(
		principal: Principal,
		project: ProjectRow,
		idOrShort: string,
		environmentSlug?: string,
	): DeploymentChangePreview {
		const target = this.requireRow(project, idOrShort);
		this.ctx.iam.require(principal, 'deployment:read', {
			type: 'deployment',
			id: target.id,
			projectId: project.id,
			environmentId: target.environmentId ?? undefined,
		});
		const environment = this.resolveEnvironment(project, environmentSlug);
		const fromId = environment.isProduction ? project.productionDeploymentId : environment.deploymentId;
		const from = fromId ? this.ctx.db.select().from(deployments).where(eq(deployments.id, fromId)).get() : undefined;
		const side = (row: typeof deployments.$inferSelect): DeploymentChangeSide => {
			const build = this.ctx.db
				.select({ commitSha: builds.commitSha, commitMessage: builds.commitMessage, ref: builds.ref })
				.from(builds)
				.where(and(eq(builds.projectId, project.id), eq(builds.deploymentId, row.id)))
				.orderBy(desc(builds.createdAt))
				.get();
			return {
				id: row.id,
				shortId: row.shortId,
				createdAt: new Date(row.createdAt).toISOString(),
				message: row.message,
				commitSha: build?.commitSha ?? null,
				commitMessage: build?.commitMessage ?? null,
				ref: build?.ref ?? null,
				envScope: row.envScope ?? null,
			};
		};
		const toSide = side(target);
		const fromSide = from ? side(from) : null;
		const specOf = (row: typeof deployments.$inferSelect | undefined): WorkloadSpec | null => {
			if (!row?.workloadJson) return null;
			const parsed = workloadSpecSchema.safeParse(parseJson<unknown>(row.workloadJson, null));
			return parsed.success ? parsed.data : null;
		};
		const diff = specDiff(specOf(from), specOf(target));
		let compareUrl: string | null = null;
		if (fromSide?.commitSha && toSide.commitSha && fromSide.commitSha !== toSide.commitSha) {
			const source = this.ctx.db.select({ repoUrl: gitSources.repoUrl }).from(gitSources).where(eq(gitSources.projectId, project.id)).get();
			const backwards = from!.createdAt > target.createdAt;
			compareUrl = source
				? compareLink(source.repoUrl, backwards ? toSide.commitSha : fromSide.commitSha, backwards ? fromSide.commitSha : toSide.commitSha)
				: null;
		}
		return {
			environment: { slug: environment.slug, name: environment.name, isProduction: environment.isProduction },
			from: fromSide,
			to: toSide,
			backwards: Boolean(from && from.createdAt > target.createdAt),
			compareUrl,
			releaseChanged: !from || from.releaseId !== target.releaseId,
			...diff,
		};
	}

	/**
	 * A fresh deployment of what an environment serves now (D385): the same release and site config,
	 * with today's runtime spec and variables, so a deploy hook can pick up a changed variable, a
	 * moved image tag or a restarted node without a new upload. A container image tag is re-pinned.
	 */
	async redeploy(
		principal: Principal,
		project: ProjectRow,
		options: { environment?: string; message?: string } = {},
	): Promise<DeploymentView> {
		this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
		const ticket = this.takeTicket();
		const environment = this.resolveEnvironment(project, options.environment);
		const currentId = environment.isProduction ? project.productionDeploymentId : environment.deploymentId;
		const current = currentId ? this.ctx.db.select().from(deployments).where(eq(deployments.id, currentId)).get() : undefined;
		if (!current || current.status !== 'active')
			throw new ConflictError(`${environment.name} serves no deployment yet, so there is nothing to redeploy. Deploy once first.`);
		const release = this.ctx.db.select().from(releases).where(eq(releases.id, current.releaseId)).get();
		if (!release) throw new ConflictError('The release behind the current deployment is gone; deploy again.');
		await this.ctx.quota.assertCanCreateDeployment(project.orgId, project.id);
		const imageDigest = await this.resolveImagePin(project);
		const compose = await this.resolveComposePins(project);
		const prepared = {
			release,
			config: this.configFor(current),
			snapshotId: current.configSnapshotId,
		} as PreparedRelease;
		const view = this.create(principal, project, prepared, {
			promote: true,
			environment: environment.isProduction ? undefined : environment.slug,
			message: options.message ?? `Redeploy of ${current.shortId}`,
			...(imageDigest ? { imageDigest } : {}),
			...(compose ? { compose } : {}),
			ticket,
		});
		if (imageDigest) await this.ctx.registry.pinDeployment(this.ctx.workloads.projectSpec(project)?.image, imageDigest, view.id);
		return view;
	}

	/**
	 * Non-production rollback: environments have no `promotedAt` history (that column is production
	 * only, D13), so walk the deployments created in that environment instead.
	 */
	private async rollbackEnvironment(
		principal: Principal,
		project: ProjectRow,
		environment: EnvironmentRow,
	): Promise<DeploymentView> {
		const previous = this.previousInEnvironment(project, environment);
		if (!previous)
			throw new ConflictError(
				`No earlier deployment in the ${environment.name} environment to roll back to. Promote a specific deployment instead.`,
			);
		await this.ctx.audit.wrap(
			{
				principal,
				action: 'deployment.rollback',
				resource: 'deployment',
				resourceId: previous.id,
				args: { project: project.slug, environment: environment.slug, from: environment.deploymentId },
			},
			() => {
				this.ctx.environments.setDeployment(environment, previous.id);
				this.ctx.projects.bump(project.orgId);
			},
		);
		this.retention(project);
		return this.view(previous, project);
	}

	/** Most recent active deployment in `environment` older than its current pointer. */
	private previousInEnvironment(project: ProjectRow, environment: EnvironmentRow) {
		const current = environment.deploymentId
			? this.ctx.db.select().from(deployments).where(eq(deployments.id, environment.deploymentId)).get()
			: undefined;
		const filters = [
			eq(deployments.projectId, project.id),
			eq(deployments.status, 'active'),
			eq(deployments.environmentId, environment.id),
		];
		if (current) {
			filters.push(ne(deployments.id, current.id));
			filters.push(lte(deployments.createdAt, current.createdAt));
		}
		return this.ctx.db
			.select()
			.from(deployments)
			.where(and(...filters))
			.orderBy(desc(deployments.createdAt))
			.get();
	}

	/**
	 * The most recently promoted active deployment that went live before the current production one
	 * (or, with no current production, the most recently promoted at all).
	 */
	private previouslyPromoted(project: ProjectRow, excludeId?: string) {
		const currentId = excludeId ?? project.productionDeploymentId;
		const current = currentId
			? this.ctx.db.select().from(deployments).where(eq(deployments.id, currentId)).get()
			: undefined;
		const filters = [
			eq(deployments.projectId, project.id),
			eq(deployments.status, 'active'),
			isNotNull(deployments.promotedAt),
		];
		if (currentId) filters.push(ne(deployments.id, currentId));
		// `<=` so two promotions in the same millisecond still have an order (by createdAt below).
		if (current?.promotedAt != null) filters.push(lte(deployments.promotedAt, current.promotedAt));
		return this.ctx.db
			.select()
			.from(deployments)
			.where(and(...filters))
			.orderBy(desc(deployments.promotedAt), desc(deployments.createdAt))
			.get();
	}

	/**
	 * Abandon a deployment whose release command failed before any copy moved (HA-PLAN H25): put
	 * the production and environment pointers back and restore the previous spec, but do not touch
	 * the copies, which are already running it. `revertFailedRelease` is for a rollout that has
	 * already reached a copy.
	 */
	abandonFailedRelease(project: ProjectRow, failedId: string | null, previousId: string, reason: string): void {
		const now = this.ctx.now();
		const production = failedId !== null && project.productionDeploymentId === failedId;
		if (production) {
			this.ctx.db
				.update(projects)
				.set({ productionDeploymentId: previousId, updatedAt: now })
				.where(eq(projects.id, project.id))
				.run();
			const environment = this.ctx.environments.ensureProduction(project);
			this.ctx.environments.setDeployment(environment, previousId);
		}
		this.ctx.workloads.syncDeployment(project, previousId, { auto: true, holdCopies: true });
		this.ctx.projects.bump(project.orgId);
		this.ctx.audit.record({
			principal: buildSystemPrincipal('system:rollout', project.orgId),
			action: 'deployment.auto_rollback',
			resource: 'deployment',
			resourceId: previousId,
			args: { project: project.slug, from: failedId, production, reason },
			result: 'ok',
		});
	}

	/**
	 * Put the release before a failed one back, on the controller's own authority (SCALING §4).
	 * When the failed deployment was production the pointer moves back with it, so routes, the
	 * environment and the workload agree; otherwise only the workload returns to what it ran.
	 */
	revertFailedRelease(project: ProjectRow, failedId: string | null, previousId: string, reason: string): void {
		const now = this.ctx.now();
		const production = failedId !== null && project.productionDeploymentId === failedId;
		if (production) this.setProduction(project, previousId, now, { auto: true });
		else {
			this.ctx.workloads.syncDeployment(project, previousId, { auto: true });
			this.ctx.projects.bump(project.orgId);
		}
		this.ctx.audit.record({
			principal: buildSystemPrincipal('system:rollout', project.orgId),
			action: 'deployment.auto_rollback',
			resource: 'deployment',
			resourceId: previousId,
			args: { project: project.slug, from: failedId, production, reason },
			result: 'ok',
		});
		if (production) {
			const previous = this.ctx.db.select().from(deployments).where(eq(deployments.id, previousId)).get();
			this.ctx.events.emitDeployment(project.orgId, project.id, 'promoted', {
				project: project.slug,
				deploymentId: previousId,
				shortId: previous?.shortId ?? previousId,
				environment: 'production',
				production: true,
				rollback: true,
				automatic: true,
				from: failedId,
			});
		}
	}

	private setProduction(project: ProjectRow, deploymentId: string | null, now: number, options: { auto?: boolean } = {}): void {
		this.ctx.db
			.update(projects)
			.set({ productionDeploymentId: deploymentId, updatedAt: now })
			.where(eq(projects.id, project.id))
			.run();
		const environment = this.ctx.environments.ensureProduction(project);
		this.ctx.environments.setDeployment(environment, deploymentId);
		// Rollback restores the runtime spec and placement recorded on that deployment (D17).
		if (deploymentId && project.runtime !== 'static') {
			this.ctx.workloads.syncDeployment(project, deploymentId, options);
			// A person's promote or rollback is what runs now: a deploy still in flight from before it
			// must not land on top of it afterwards. An automatic rollback is not: a fix that was
			// already deploying when the rollout failed still lands.
			if (!options.auto) this.markLanded(project.id, this.takeTicket());
		}
		this.ctx.projects.bump(project.orgId);
	}

	/** Deployments that became production since `since` (used by the 5xx-after-promote alert). */
	recentlyPromoted(since: number) {
		return this.ctx.sqlite
			.query<
				{ id: string; short_id: string; project_id: string; slug: string; org_id: string; promoted_at: number },
				[number]
			>(
				`SELECT d.id, d.short_id, d.project_id, p.slug, d.org_id, d.promoted_at
				 FROM deployments d JOIN projects p ON p.id = d.project_id
				 WHERE d.promoted_at >= ? AND d.status = 'active'
				   AND p.production_deployment_id = d.id AND p.deleted_at IS NULL`,
			)
			.all(since);
	}

	async setPinned(principal: Principal, project: ProjectRow, idOrShort: string, pinned: boolean): Promise<DeploymentView> {
		const row = this.requireRow(project, idOrShort);
		this.ctx.iam.require(principal, 'deployment:promote', {
			type: 'deployment',
			id: row.id,
			projectId: project.id,
			environmentId: row.environmentId ?? undefined,
		});
		this.ctx.db.update(deployments).set({ pinned }).where(eq(deployments.id, row.id)).run();
		this.retention(project);
		return this.view({ ...row, pinned }, project);
	}

	async delete(principal: Principal, project: ProjectRow, idOrShort: string): Promise<void> {
		const row = this.requireRow(project, idOrShort);
		this.ctx.iam.require(principal, 'deployment:delete', {
			type: 'deployment',
			id: row.id,
			projectId: project.id,
			environmentId: row.environmentId ?? undefined,
		});
		const now = this.ctx.now();
		await this.ctx.audit.wrap(
			{ principal, action: 'deployment.delete', resource: 'deployment', resourceId: row.id, args: { project: project.slug } },
			() => {
				this.ctx.db
					.update(deployments)
					.set({ status: 'deleted', deletedAt: now })
					.where(eq(deployments.id, row.id))
					.run();
				if (project.productionDeploymentId === row.id) {
					// Fall back to what was live before (promotion history), or nothing: never a
					// preview that was never promoted.
					const previous = this.previouslyPromoted(project, row.id);
					this.setProduction(project, previous?.id ?? null, now);
				} else {
					this.ctx.projects.bump(project.orgId);
				}
				// Any environment pointing at the deleted deployment falls back, or stops serving,
				// rather than routing to a deleted release. Production moved above.
				for (const environment of this.ctx.environments.rows(project.id)) {
					if (environment.isProduction || environment.deploymentId !== row.id) continue;
					this.ctx.environments.setDeployment(
						environment,
						this.previousInEnvironment(project, environment)?.id ?? null,
					);
				}
			},
		);
		this.retention(project);
	}

	private requireRow(project: ProjectRow, idOrShort: string) {
		const row =
			this.ctx.db.select().from(deployments).where(and(eq(deployments.projectId, project.id), eq(deployments.id, idOrShort))).get() ??
			this.ctx.db.select().from(deployments).where(and(eq(deployments.projectId, project.id), eq(deployments.shortId, idOrShort))).get();
		if (!row || row.status === 'deleted') throw new NotFoundError('Deployment');
		return row;
	}

	/** Keep the last N unpinned deployments plus pinned and production; GC unreferenced releases. */
	retention(project: ProjectRow): void {
		const keep = this.ctx.quota.retention(project.orgId, project.id);
		if (keep < 0) return;
		const rows = this.ctx.db
			.select()
			.from(deployments)
			.where(and(eq(deployments.projectId, project.id), eq(deployments.status, 'active')))
			.orderBy(desc(deployments.createdAt))
			.all();
		// Every environment pointer protects its deployment from retention, not just production.
		const environmentPointers = new Set(
			this.ctx.environments
				.rows(project.id)
				.map((environment) => environment.deploymentId)
				.filter((id): id is string => Boolean(id)),
		);
		let unpinned = 0;
		const remove: string[] = [];
		for (const row of rows) {
			const isProduction = row.id === project.productionDeploymentId;
			if (row.pinned || isProduction || environmentPointers.has(row.id)) continue;
			unpinned++;
			if (unpinned > keep) remove.push(row.id);
		}
		if (remove.length) {
			this.ctx.db
				.update(deployments)
				.set({ status: 'deleted', deletedAt: this.ctx.now() })
				.where(inArray(deployments.id, remove))
				.run();
		}
		void this.gcReleases(project.orgId);
	}

	private readonly gcQueue = new Map<string, Promise<void>>();
	private readonly objectDeletes = new Map<string, Promise<void>>();

	/**
	 * Delete release rows no surviving deployment references, and their objects once no release in
	 * *any* org uses them (keys are content-addressed and shared across orgs). Runs are serialised per
	 * org; each row is re-checked and deleted in one statement, before its object is touched.
	 */
	gcReleases(orgId: string): Promise<void> {
		const previous = this.gcQueue.get(orgId) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(() => this.runGc(orgId));
		this.gcQueue.set(orgId, run);
		void run
			.finally(() => {
				if (this.gcQueue.get(orgId) === run) this.gcQueue.delete(orgId);
			})
			.catch(() => undefined);
		return run;
	}

	/** Resolves once any in-flight GC delete of `objectKey` has finished, so a re-upload can't be clobbered. */
	async objectDeleteSettled(objectKey: string): Promise<void> {
		await this.objectDeletes.get(objectKey)?.catch(() => undefined);
	}

	private async runGc(orgId: string): Promise<void> {
		const candidates = this.ctx.sqlite
			.query<{ id: string; object_key: string }, [string]>(
				`SELECT id, object_key FROM releases r WHERE org_id = ?
				 AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.release_id = r.id AND d.status != 'deleted')`,
			)
			.all(orgId);
		for (const candidate of candidates) {
			const removed = this.ctx.sqlite.run(
				`DELETE FROM releases WHERE id = ?
				 AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.release_id = ? AND d.status != 'deleted')`,
				[candidate.id, candidate.id],
			);
			if (removed.changes === 0) continue;
			const shared = this.ctx.db
				.select({ id: releases.id })
				.from(releases)
				.where(eq(releases.objectKey, candidate.object_key))
				.get();
			if (shared) continue;
			const deletion = this.ctx.objectStore.delete(candidate.object_key);
			this.objectDeletes.set(candidate.object_key, deletion);
			try {
				await deletion;
			} finally {
				if (this.objectDeletes.get(candidate.object_key) === deletion) this.objectDeletes.delete(candidate.object_key);
			}
		}
	}

	/**
	 * Prune: delete one release row when no surviving deployment references it and it is older than
	 * `createdBefore` (a release row is inserted before its deployment), then its object once no
	 * release in any org uses the key. Returns the bytes freed, or null when the release was kept.
	 */
	async deleteReleaseIfUnused(releaseId: string, createdBefore: number): Promise<number | null> {
		const row = this.ctx.db.select().from(releases).where(eq(releases.id, releaseId)).get();
		if (!row) return null;
		const removed = this.ctx.sqlite.run(
			`DELETE FROM releases WHERE id = ? AND created_at < ?
			 AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.release_id = ? AND d.status != 'deleted')`,
			[releaseId, createdBefore, releaseId],
		);
		if (removed.changes === 0) return null;
		const shared = this.ctx.db.select({ id: releases.id }).from(releases).where(eq(releases.objectKey, row.objectKey)).get();
		if (!shared) await this.deleteTrackedObject(row.objectKey);
		return shared ? 0 : row.sizeBytes;
	}

	/**
	 * Prune (platform scope): delete a stored object that no release or live upload references.
	 * Re-checks the rows immediately before deleting. Returns whether it was deleted.
	 */
	async deleteObjectIfUnreferenced(key: string): Promise<boolean> {
		if (key.startsWith('releases/')) {
			if (this.ctx.db.select({ id: releases.id }).from(releases).where(eq(releases.objectKey, key)).get()) return false;
		} else if (key.startsWith('uploads/')) {
			const live = this.ctx.sqlite
				.query<{ id: string }, [string]>("SELECT id FROM upload_sessions WHERE object_key = ? AND status = 'pending' LIMIT 1")
				.get(key);
			if (live) return false;
		} else return false;
		await this.deleteTrackedObject(key);
		return true;
	}

	/** Delete an object while letting a concurrent re-upload wait for it (`objectDeleteSettled`). */
	private async deleteTrackedObject(key: string): Promise<void> {
		const deletion = this.ctx.objectStore.delete(key);
		this.objectDeletes.set(key, deletion);
		try {
			await deletion;
		} finally {
			if (this.objectDeletes.get(key) === deletion) this.objectDeletes.delete(key);
		}
	}

	/** The parsed config a route needs at activation. */
	configFor(row: typeof deployments.$inferSelect): ParsedConfig {
		const snapshot = this.ctx.db
			.select()
			.from(configSnapshots)
			.where(eq(configSnapshots.id, row.configSnapshotId))
			.get();
		return parseSnapshot(snapshot?.siteConfigJson);
	}
}

function parseSnapshot(json: string | undefined): ParsedConfig {
	return parseJson<ParsedConfig>(json, {
		config: { spa: false, cleanUrls: false, trailingSlash: 'ignore', notFound: null },
		redirects: [],
		headers: [],
	});
}

/** Spec fields the change preview compares, with how each reads in the dialog. */
const SPEC_DIFF_FIELDS = [
	'runtime',
	'image',
	'imageDigest',
	'command',
	'port',
	'memoryMb',
	'cpus',
	'healthPath',
	'readinessPath',
	'healthTimeoutSeconds',
	'healthIntervalSeconds',
	'ingress',
	'idleStopSeconds',
] as const;

function readable(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (Array.isArray(value)) return value.join(' ');
	return String(value);
}

/** The runtime spec and variable-name differences between two deployments (D380). */
export function specDiff(
	from: WorkloadSpec | null,
	to: WorkloadSpec | null,
): Pick<DeploymentChangePreview, 'spec' | 'env' | 'secrets'> {
	const spec: DeploymentChangePreview['spec'] = [];
	if (from || to) {
		for (const field of SPEC_DIFF_FIELDS) {
			const a = readable(from?.[field]);
			const b = readable(to?.[field]);
			if (a !== b) spec.push({ field, from: a, to: b });
		}
	}
	const fromEnv = from?.env ?? {};
	const toEnv = to?.env ?? {};
	const env = { added: [] as string[], removed: [] as string[], changed: [] as string[] };
	for (const name of Object.keys(toEnv)) {
		if (!Object.hasOwn(fromEnv, name)) env.added.push(name);
		else if (fromEnv[name] !== toEnv[name]) env.changed.push(name);
	}
	for (const name of Object.keys(fromEnv)) if (!Object.hasOwn(toEnv, name)) env.removed.push(name);
	const key = (ref: WorkloadSpec['secrets'][number]) => `${ref.name}@${ref.version ?? 'latest'}/${ref.delivery}`;
	const fromSecrets = new Map((from?.secrets ?? []).map((ref) => [ref.name, key(ref)]));
	const toSecrets = new Map((to?.secrets ?? []).map((ref) => [ref.name, key(ref)]));
	const secrets = { added: [] as string[], removed: [] as string[] };
	for (const [name, value] of toSecrets) if (fromSecrets.get(name) !== value) secrets.added.push(name);
	for (const [name, value] of fromSecrets) if (toSecrets.get(name) !== value) secrets.removed.push(name);
	return {
		spec,
		env: { added: env.added.sort(), removed: env.removed.sort(), changed: env.changed.sort() },
		secrets: { added: secrets.added.sort(), removed: secrets.removed.sort() },
	};
}

/**
 * A browser link comparing two commits on the repository's forge, or null when the URL is not one
 * we can turn into a web address. GitLab uses `/-/compare/`; GitHub, Gitea and Forgejo `/compare/`.
 */
export function compareLink(repoUrl: string, base: string, head: string): string | null {
	let web = repoUrl.trim();
	const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(web);
	if (scp) web = `https://${scp[1]}/${scp[2]}`;
	if (web.startsWith('ssh://')) {
		try {
			const url = new URL(web);
			web = `https://${url.hostname}${url.pathname}`;
		} catch {
			return null;
		}
	}
	if (!/^https?:\/\//.test(web)) return null;
	try {
		const url = new URL(web);
		url.username = '';
		url.password = '';
		web = url.toString();
	} catch {
		return null;
	}
	web = web.replace(/\.git\/?$/, '').replace(/\/+$/, '');
	const gitlab = /gitlab/i.test(new URL(web).hostname);
	return `${web}${gitlab ? '/-/compare/' : '/compare/'}${base}...${head}`;
}
