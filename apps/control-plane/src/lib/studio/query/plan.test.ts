import { describe, expect, test } from 'bun:test';
import { maxCost, planTree } from './plan.js';

describe('planTree (D413)', () => {
	test('Postgres JSON plans keep node types, relations, costs and children', () => {
		const tree = planTree([
			{
				Plan: {
					'Node Type': 'Hash Join',
					'Join Type': 'Inner',
					'Total Cost': 120.5,
					'Plan Rows': 40,
					'Hash Cond': '(o.user_id = u.id)',
					Plans: [
						{ 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Alias: 'o', 'Total Cost': 80, 'Plan Rows': 400, Filter: '(total > 10)' },
						{ 'Node Type': 'Index Scan', 'Relation Name': 'users', Alias: 'users', 'Index Name': 'users_pkey', 'Total Cost': 8, 'Plan Rows': 1 }
					]
				},
				'Planning Time': 0.1
			}
		]);
		expect(tree).not.toBeNull();
		const root = tree![0]!;
		expect(root.label).toBe('Inner Hash Join');
		expect(root.detail).toEqual(['Hash Cond: (o.user_id = u.id)']);
		expect(root.children.map((child) => child.label)).toEqual(['Seq Scan on orders o', 'Index Scan on users using users_pkey']);
		expect(root.children[0]!.detail).toEqual(['Filter: (total > 10)']);
		expect(maxCost(tree!)).toBe(120.5);
	});

	test('ClickHouse plans name the table read and what each index left', () => {
		const tree = planTree([
			{
				Plan: {
					'Node Type': 'Sorting',
					Description: 'Sorting for ORDER BY',
					Plans: [
						{
							'Node Type': 'ReadFromMergeTree',
							Description: 'app.t',
							Indexes: [
								{ Type: 'PrimaryKey', Keys: ['id'], Condition: '(id in [6, +Inf))', 'Initial Parts': 12, 'Selected Parts': 1, 'Initial Granules': 900, 'Selected Granules': 3 },
								{ Type: 'Skip', Name: 'idx_s', 'Initial Parts': 1, 'Selected Parts': 0, 'Initial Granules': 3, 'Selected Granules': 0 }
							]
						}
					]
				}
			}
		]);
		expect(tree![0]).toMatchObject({ label: 'Sorting', detail: ['Sorting for ORDER BY'], cost: null });
		expect(tree![0]!.children[0]).toMatchObject({
			label: 'ReadFromMergeTree app.t',
			detail: ['PrimaryKey (id): (id in [6, +Inf)), 1/12 parts, 3/900 granules', 'Skip idx_s: 0/1 parts, 0/3 granules']
		});
		expect(maxCost(tree!)).toBeNull();
	});

	test('MySQL plans: query block, sort, nested loop of tables', () => {
		const tree = planTree({
			query_block: {
				select_id: 1,
				cost_info: { query_cost: '12.50' },
				ordering_operation: {
					using_filesort: true,
					nested_loop: [
						{ table: { table_name: 'o', access_type: 'ALL', rows_examined_per_scan: 100, cost_info: { prefix_cost: '10.0' } } },
						{ table: { table_name: 'u', access_type: 'eq_ref', key: 'PRIMARY', rows_examined_per_scan: 1, attached_condition: '(u.active = 1)' } }
					]
				}
			}
		});
		const root = tree![0]!;
		expect(root.label).toBe('Query block #1');
		expect(root.cost).toBe(12.5);
		const sort = root.children[0]!;
		expect(sort.label).toBe('Sort');
		expect(sort.detail).toEqual(['using filesort']);
		const loop = sort.children[0]!;
		expect(loop.label).toBe('Nested loop');
		expect(loop.children.map((child) => child.label)).toEqual(['ALL o', 'EQ_REF u using PRIMARY']);
		expect(loop.children[1]!.detail).toEqual(['Condition: (u.active = 1)']);
	});

	test('MongoDB winning plans and unknown shapes', () => {
		const tree = planTree({ queryPlanner: { winningPlan: { stage: 'FETCH', inputStage: { stage: 'IXSCAN', indexName: 'email_1' } } } });
		expect(tree![0]!.label).toBe('FETCH');
		expect(tree![0]!.children[0]!.detail).toEqual(['Index: email_1']);
		expect(planTree('Seq Scan on t')).toBeNull();
		expect(planTree({ something: 1 })).toBeNull();
	});
});
