/** Pure wire types and formatters for `yoal ai` (docs/AI.md). */

export interface AiCatalogueEntryView {
	id: string;
	name: string;
	displayName: string;
	description: string;
	tasks: string[];
	engine: string;
	format: string;
	bytes: number;
	profile: { minMemoryMb: number; devices: string[] };
	licence: { spdx?: string; custom?: string; commercialUse: string; conditions?: string[] };
	enabled: boolean;
	modelId: string | null;
	benchmarkNote?: string;
}

export interface AiModelView {
	id: string;
	scope: string;
	name: string;
	tasks: string[];
	engine: string;
	format: string;
	bytes: number;
	status: string;
	profile: { minMemoryMb: number };
	licence: { spdx?: string; custom?: string };
}

export interface AiServerAttachmentView {
	projectId: string;
	projectSlug: string;
	envPrefix: string;
}

export interface AiServerView {
	id: string;
	name: string;
	modelName: string;
	tasks: string[];
	engine: string;
	engineVersion: string;
	protocol: string;
	nodeId: string | null;
	hostPort: number | null;
	memoryMb: number;
	cpus: number;
	status: string;
	statusReason?: string | null;
	attachments: AiServerAttachmentView[];
}

export interface AiKeyView {
	id: string;
	name: string;
	start: string;
	models: string[];
	limits: { rpm: number; tpm: number; dailyTokenBudget: number | null };
	revokedAt: number | null;
}

export interface AiProviderView {
	id: string;
	name: string;
	kind: string;
	baseUrl: string;
	models: string[];
	enabled: boolean;
	routePrefix: string;
}

export interface AiAliasView {
	id: string;
	name: string;
	routeName: string;
	targets: Array<{ route: string; weight: number }>;
	fallbackOn: string[];
	timeoutMs: number | null;
	cache?: { enabled: boolean; ttlSeconds: number };
}

export interface AiPolicyView {
	id: string;
	name: string;
	scope: string;
	targetId: string | null;
	moderation: { input: string; output: string; model: string; threshold: number };
	logging: string;
}

export interface AiJobView {
	id: string;
	task: string;
	model: string;
	status: string;
	totalItems: number;
	completedItems: number;
	failedItems: number;
	error: string | null;
	/** JSON lines; only when one job is read. */
	resultsJsonl: string | null;
}

export interface AiUploadRuleView {
	id: string;
	name: string;
	storageName: string;
	bucket: string;
	prefix: string | null;
	action: string;
	model: string;
	quarantinePrefix: string | null;
	approvePrefix: string | null;
	enabled: boolean;
}

export interface AiUsageSummaryView {
	totals: {
		requests: number;
		errors: number;
		cacheHits?: number;
		inputTokens: number;
		outputTokens: number;
		images: number;
		pages: number;
		audioSeconds: number;
	};
	rows: Array<{
		hour: number;
		route: string;
		task: string;
		requests: number;
		cacheHits?: number;
		inputTokens: number;
		outputTokens: number;
		images: number;
		pages: number;
		avgLatencyMs: number;
	}>;
}

export function formatAiBytes(bytes: number): string {
	if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
	if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(0)} MB`;
	if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(0)} KB`;
	return `${bytes} B`;
}

export function formatCatalogueRows(entries: readonly AiCatalogueEntryView[]): string[][] {
	return entries.map((e) => [
		e.id,
		e.name,
		e.engine,
		e.tasks.join(','),
		formatAiBytes(e.bytes),
		`${e.profile.minMemoryMb} MB`,
		e.licence.spdx ?? e.licence.custom ?? 'custom',
		e.enabled ? 'enabled' : 'disabled',
	]);
}

export function formatModelRows(models: readonly AiModelView[]): string[][] {
	return models.map((m) => [
		m.name,
		m.scope,
		m.engine,
		m.tasks.join(','),
		formatAiBytes(m.bytes),
		`${m.profile.minMemoryMb} MB`,
		m.licence.spdx ?? m.licence.custom ?? 'custom',
		m.status,
	]);
}

export function formatServerRows(servers: readonly AiServerView[]): string[][] {
	return servers.map((s) => [
		s.name,
		s.status === 'ready' || !s.statusReason ? s.status : `${s.status}: ${s.statusReason.slice(0, 80)}`,
		s.modelName,
		s.engine,
		`${s.memoryMb} MB`,
		`${s.cpus}`,
		s.hostPort ? `127.0.0.1:${s.hostPort}` : '-',
		s.attachments.map((a) => `${a.projectSlug}(${a.envPrefix})`).join(', ') || '-',
	]);
}
