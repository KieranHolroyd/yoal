/**
 * Explain plans as one tree shape (D413), whatever the engine returned: Postgres
 * `EXPLAIN (FORMAT JSON)`, ClickHouse `EXPLAIN json = 1` (the same shape), MySQL/MariaDB `EXPLAIN FORMAT=JSON` and MongoDB `explain`. The raw JSON
 * stays available beside it; `planTree` returns null for a shape it does not know.
 */

export interface PlanNode {
	/** `Seq Scan on orders`, `Nested loop`, `IXSCAN`… */
	label: string;
	/** Conditions, keys and other one-line facts. */
	detail: string[];
	/** The planner's cumulative cost for this node, when it gives one. */
	cost: number | null;
	/** Estimated rows (or actual rows when the plan was analysed). */
	rows: number | null;
	children: PlanNode[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const num = (value: unknown): number | null => {
	const parsed = typeof value === 'string' ? Number(value) : value;
	return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
};

const text = (value: unknown): string | null =>
	typeof value === 'string' && value.trim() ? value : null;

// ---------------------------------------------------------------- Postgres

const PG_DETAIL_KEYS = [
	'Index Cond',
	'Recheck Cond',
	'Hash Cond',
	'Merge Cond',
	'Join Filter',
	'Filter',
	'Sort Key',
	'Group Key',
	'Output'
] as const;

/** `PrimaryKey (id): (id in [6, +Inf)), 1/12 parts, 3/900 granules`: how much an index left to read. */
function clickhouseIndex(index: Record<string, unknown>): string {
	const name = text(index['Name']);
	const keys = Array.isArray(index['Keys']) ? ` (${index['Keys'].join(', ')})` : '';
	const facts: string[] = [];
	const condition = text(index['Condition']);
	if (condition) facts.push(condition);
	for (const unit of ['Parts', 'Granules']) {
		const selected = num(index[`Selected ${unit}`]);
		const initial = num(index[`Initial ${unit}`]);
		if (selected !== null && initial !== null) facts.push(`${selected}/${initial} ${unit.toLowerCase()}`);
	}
	return `${text(index['Type']) ?? 'Index'}${name ? ` ${name}` : ''}${keys}: ${facts.join(', ')}`;
}

function pgNode(node: Record<string, unknown>): PlanNode {
	const type = text(node['Node Type']) ?? 'Plan';
	const join = text(node['Join Type']);
	const relation = text(node['Relation Name']);
	const alias = text(node['Alias']);
	const index = text(node['Index Name']);
	const parts = [join && type.includes('Join') ? `${join} ${type}` : type];
	if (relation) parts.push(`on ${relation}${alias && alias !== relation ? ` ${alias}` : ''}`);
	if (index) parts.push(`using ${index}`);
	const detail: string[] = [];
	// ClickHouse: what the step is for, or the table it reads.
	const description = text(node['Description']);
	if (description && type.startsWith('ReadFrom')) parts.push(description);
	else if (description) detail.push(description);
	if (Array.isArray(node['Indexes'])) detail.push(...node['Indexes'].filter(isRecord).map(clickhouseIndex));
	for (const key of PG_DETAIL_KEYS) {
		const value = node[key];
		if (Array.isArray(value)) detail.push(`${key}: ${value.join(', ')}`);
		else if (text(value)) detail.push(`${key}: ${value as string}`);
	}
	const actual = num(node['Actual Total Time']);
	if (actual !== null) detail.push(`actual ${actual} ms × ${num(node['Actual Loops']) ?? 1} loops`);
	const children = Array.isArray(node['Plans'])
		? (node['Plans'] as unknown[]).filter(isRecord).map(pgNode)
		: [];
	return {
		label: parts.join(' '),
		detail,
		cost: num(node['Total Cost']),
		rows: num(node['Actual Rows']) ?? num(node['Plan Rows']),
		children
	};
}

// ---------------------------------------------------------------- MySQL / MariaDB

const MYSQL_OPERATIONS: Record<string, string> = {
	ordering_operation: 'Sort',
	grouping_operation: 'Group',
	duplicates_removal: 'Distinct',
	windowing: 'Window',
	filesort: 'Filesort',
	temporary_table: 'Temporary table',
	read_sorted_file: 'Read sorted file',
	materialized_from_subquery: 'Materialised subquery',
	union_result: 'Union'
};

function mysqlTable(table: Record<string, unknown>): PlanNode {
	const name = text(table['table_name']) ?? 'table';
	const access = text(table['access_type']);
	const key = text(table['key']);
	const detail: string[] = [];
	const condition = text(table['attached_condition']);
	if (condition) detail.push(`Condition: ${condition}`);
	const used = table['used_key_parts'];
	if (Array.isArray(used)) detail.push(`Key parts: ${used.join(', ')}`);
	const costInfo = isRecord(table['cost_info']) ? table['cost_info'] : {};
	const children = mysqlChildren(table);
	return {
		label: `${access ? `${access.toUpperCase()} ` : ''}${name}${key ? ` using ${key}` : ''}`,
		detail,
		cost: num(costInfo['prefix_cost']) ?? num(costInfo['read_cost']),
		rows: num(table['rows_produced_per_join']) ?? num(table['rows_examined_per_scan']) ?? num(table['rows']),
		children
	};
}

function mysqlChildren(block: Record<string, unknown>): PlanNode[] {
	const children: PlanNode[] = [];
	for (const [key, value] of Object.entries(block)) {
		if (key === 'table' && isRecord(value)) children.push(mysqlTable(value));
		else if (key === 'nested_loop' && Array.isArray(value)) {
			const items = value
				.filter(isRecord)
				.flatMap((item) => (isRecord(item['table']) ? [mysqlTable(item['table'])] : mysqlChildren(item)));
			children.push({ label: 'Nested loop', detail: [], cost: null, rows: null, children: items });
		} else if (key === 'query_block' && isRecord(value)) children.push(mysqlBlock(value));
		else if (key === 'query_specifications' && Array.isArray(value)) {
			for (const spec of value.filter(isRecord))
				if (isRecord(spec['query_block'])) children.push(mysqlBlock(spec['query_block']));
		} else if (key in MYSQL_OPERATIONS && isRecord(value)) {
			const detail: string[] = [];
			if (value['using_filesort'] === true) detail.push('using filesort');
			if (value['using_temporary_table'] === true) detail.push('using temporary table');
			children.push({
				label: MYSQL_OPERATIONS[key]!,
				detail,
				cost: null,
				rows: null,
				children: mysqlChildren(value)
			});
		}
	}
	return children;
}

function mysqlBlock(block: Record<string, unknown>): PlanNode {
	const costInfo = isRecord(block['cost_info']) ? block['cost_info'] : {};
	const id = num(block['select_id']);
	return {
		label: id !== null ? `Query block #${id}` : 'Query block',
		detail: text(block['message']) ? [block['message'] as string] : [],
		cost: num(costInfo['query_cost']),
		rows: null,
		children: mysqlChildren(block)
	};
}

// ---------------------------------------------------------------- MongoDB

function mongoStage(stage: Record<string, unknown>): PlanNode {
	const detail: string[] = [];
	const index = text(stage['indexName']);
	if (index) detail.push(`Index: ${index}`);
	if (isRecord(stage['filter'])) detail.push(`Filter: ${JSON.stringify(stage['filter'])}`);
	const inputs = [
		...(isRecord(stage['inputStage']) ? [stage['inputStage']] : []),
		...(Array.isArray(stage['inputStages']) ? stage['inputStages'].filter(isRecord) : [])
	];
	return {
		label: text(stage['stage']) ?? 'stage',
		detail,
		cost: null,
		rows: num(stage['nReturned']),
		children: inputs.map(mongoStage)
	};
}

/** One tree for any supported engine's plan, or null when the shape is unknown. */
export function planTree(plan: unknown): PlanNode[] | null {
	// Postgres: `[{ "Plan": {...}, "Planning Time": … }]`.
	if (Array.isArray(plan) && plan.length > 0 && plan.every((item) => isRecord(item) && isRecord(item['Plan'])))
		return plan.map((item) => pgNode((item as Record<string, Record<string, unknown>>)['Plan']!));
	if (!isRecord(plan)) return null;
	if (isRecord(plan['Plan'])) return [pgNode(plan['Plan'])];
	// MySQL and MariaDB.
	if (isRecord(plan['query_block'])) return [mysqlBlock(plan['query_block'])];
	// MongoDB: `queryPlanner.winningPlan` (find) or a stage tree.
	const planner = isRecord(plan['queryPlanner']) ? plan['queryPlanner'] : null;
	const winning = planner && isRecord(planner['winningPlan']) ? planner['winningPlan'] : null;
	if (winning) return [mongoStage(isRecord(winning['queryPlan']) ? winning['queryPlan'] : winning)];
	if (text(plan['stage'])) return [mongoStage(plan)];
	return null;
}

/** The most expensive node's cost, for scaling cost bars (null when no node has a cost). */
export function maxCost(nodes: PlanNode[]): number | null {
	let max: number | null = null;
	const visit = (node: PlanNode) => {
		if (node.cost !== null) max = Math.max(max ?? 0, node.cost);
		node.children.forEach(visit);
	};
	nodes.forEach(visit);
	return max;
}
