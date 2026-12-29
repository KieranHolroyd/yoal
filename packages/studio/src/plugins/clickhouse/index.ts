/**
 * ClickHouse studio plugin (D537), over the HTTP interface. The session is scoped to
 * `target.database`, so the tree root lists tables and views directly (`schemas: false`).
 *
 * Rows are not edited in place (`edit: false`): a ClickHouse primary key is a sort order, not a
 * unique key, so no edit could promise to change exactly the row on screen, and there is no
 * transaction to take a batch back in.
 */
import type { StudioPlugin } from '../../driver.ts';
import type { StudioCapabilities } from '../../protocol.ts';
import { CLICKHOUSE_STRUCTURE } from './ddl.ts';
import { ClickHouseSession } from './session.ts';

export const clickhousePlugin: StudioPlugin = {
	id: 'clickhouse',
	engines: ['clickhouse'],
	capabilities(): StudioCapabilities {
		return {
			family: 'relational',
			language: 'sql',
			dialect: 'clickhouse',
			edit: false,
			cancel: 'kill-op',
			explain: true,
			schemas: false,
			structure: [...CLICKHOUSE_STRUCTURE],
		};
	},
	connect: (target, options) => ClickHouseSession.open(target, options),
};
