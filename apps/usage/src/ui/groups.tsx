import { formatCount, formatPercent, GROUP_TITLES, humanize, type GroupStats } from './api.ts';
import { BarList, NameFlag } from './charts.tsx';
import { Card } from './components.tsx';

/**
 * The default view of a group of counters (D526), so a group nobody has defined yet is shown the
 * day it arrives: a list as each name's share of reporting installs, numbers as a table of totals
 * and medians. Contract groups get a nicer title; everything else is titled from its name.
 */

function reportingNote(group: GroupStats, active: number): string {
	if (group.reporting === active) return `${formatCount(group.reporting)} reporting installs`;
	return `${formatCount(group.reporting)} of ${formatCount(active)} active installs report this`;
}

export function GroupCard({ group, active, limit = 10 }: { group: GroupStats; active: number; limit?: number }) {
	const known = GROUP_TITLES[group.name];
	const title = known?.title ?? humanize(group.name);
	const note = known ? `${known.note}. ${reportingNote(group, active)}.` : `${reportingNote(group, active)}.`;
	if (group.kind === 'list')
		return (
			<Card title={title} note={note}>
				<BarList label={title} items={group.items} total={group.reporting} limit={limit} format={humanize} />
			</Card>
		);
	return (
		<Card title={title} note={note}>
			<GroupTable group={group} />
		</Card>
	);
}

/** Numbers: one row per name, over the installs that sent it. */
export function GroupTable({ group }: { group: GroupStats }) {
	if (group.kind === 'list') return null;
	const shown = (item: { installs: number; known?: boolean }) => item.installs > 0 || item.known !== false;
	if (!group.items.some(shown)) return <p className="empty">No installs reported in this window.</p>;
	if (group.kind === 'counts') {
		const rows = group.items.filter(shown);
		return (
			<div className="table-wrap">
				<table>
					<thead>
						<tr>
							<th>Name</th>
							<th className="num">Installs reporting</th>
							<th className="num">Total</th>
							<th className="num">Median</th>
							<th className="num">Average</th>
						</tr>
					</thead>
					<tbody>
						{rows.map((item) => (
							<tr key={item.name}>
								<td>
									{humanize(item.name)}
									<NameFlag item={item} total={group.reporting} />
								</td>
								<td className="num">{formatCount(item.installs)}</td>
								<td className="num">{formatCount(item.total)}</td>
								<td className="num">{item.median.toLocaleString('en')}</td>
								<td className="num">{item.average.toLocaleString('en')}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		);
	}
	const rows = group.items.filter(shown);
	return (
		<div className="table-wrap">
			<table>
				<thead>
					<tr>
						<th>Name</th>
						<th className="num">Installs</th>
						{group.fields.map((field) => (
							<th key={field} className="num">
								{humanize(field)}, total · median
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((item) => (
						<tr key={item.name}>
							<td>
								{humanize(item.name)}
								<NameFlag item={item} total={group.reporting} />
							</td>
							<td className="num">
								{formatCount(item.installs)} <small className="muted">{formatPercent(item.installs, group.reporting)}</small>
							</td>
							{group.fields.map((field) => (
								<td key={field} className="num">
									{item.fields[field] ? `${formatCount(item.fields[field].total)} · ${item.fields[field].median.toLocaleString('en')}` : '–'}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
