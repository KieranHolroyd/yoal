import { useEffect, useState } from 'react';
import { ApiError, formatCount, getJson, GROUP_TITLES, pageLabel, relativeTime, type Overview as OverviewData } from '../api.ts';
import { BarList, DailyChart } from '../charts.tsx';
import { Card, Notice, PageHead, Segmented } from '../components.tsx';
import { GroupCard } from '../groups.tsx';
import { Link, useRouter } from '../router.tsx';

export const WINDOWS = [
	{ value: 7, label: '7 days' },
	{ value: 30, label: '30 days' },
	{ value: 90, label: '90 days' },
	{ value: 365, label: '1 year' }
];

export function Overview({ onUnauthorized }: { onUnauthorized: () => void }) {
	const { search, navigate } = useRouter();
	const days = Number(search.get('days')) || 30;
	const [data, setData] = useState<OverviewData | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		getJson<OverviewData>(`/api/v1/overview?days=${days}`)
			.then((result) => {
				if (cancelled) return;
				setData(result);
				setError(null);
			})
			.catch((failure) => {
				if (cancelled) return;
				if (failure instanceof ApiError && (failure.status === 401 || failure.status === 403)) return onUnauthorized();
				setError('Could not load the numbers. Try again in a moment.');
			})
			.finally(() => !cancelled && setLoading(false));
		return () => {
			cancelled = true;
		};
	}, [days, onUnauthorized]);

	const stats = data?.stats;
	const activeInWindow = stats ? stats.os.reduce((sum, row) => sum + row.installs, 0) : 0;
	const newInWindow = data ? data.daily.reduce((sum, day) => sum + day.newInstalls, 0) : 0;
	const windowLabel = WINDOWS.find((option) => option.value === days)?.label ?? `${days} days`;
	const group = (name: string) => stats?.groups.find((entry) => entry.name === name);
	const features = group('features');
	const capabilities = group('capabilities');
	const metrics = group('metrics');
	// Any group a sender added that this dashboard has no dedicated view for.
	const others = (stats?.groups ?? []).filter((entry) => !(entry.name in GROUP_TITLES) && entry.reporting > 0);

	return (
		<>
			<PageHead
				title="Overview"
				lede={stats ? `Updated ${relativeTime(stats.generatedAt)}. Counts are installs, from each one's latest ping in the window.` : 'Usage pings from self-hosted Yoal installs.'}
				actions={<Segmented label="Time window" value={days} options={WINDOWS} onChange={(value) => navigate(`/?days=${value}`, { replace: true })} />}
			/>
			{error && <Notice kind="error">{error}</Notice>}
			{stats && stats.installs.total === 0 && (
				<Notice kind="warn">
					No pings yet. An install that turns on usage analytics sends one ping a day to <code>{window.location.origin}/api/v1/ping</code>.
				</Notice>
			)}
			{stats && data && (
				<div className={loading ? 'loading' : ''} style={{ display: 'contents' }}>
					<div className="tiles">
						<Card className="hero">
							<div className="tile-label">Active installs, last {windowLabel}</div>
							<div className="tile-value">{formatCount(activeInWindow)}</div>
							<div className="tile-note">{formatCount(stats.installs.total)} seen in total</div>
						</Card>
						<Card>
							<div className="tile-label">Active, last 7 days</div>
							<div className="tile-value">{formatCount(stats.installs.active7d)}</div>
							<div className="tile-note">{formatCount(stats.installs.active30d)} in the last 30 days</div>
						</Card>
						<Card>
							<div className="tile-label">New in window</div>
							<div className="tile-value">{formatCount(newInWindow)}</div>
							<div className="tile-note">First ping in the last {windowLabel}</div>
						</Card>
						<Card>
							<div className="tile-label">Pings, last 24 hours</div>
							<div className="tile-value">{formatCount(stats.pings.last24h)}</div>
							<div className="tile-note">{formatCount(stats.pings.inWindow)} in window</div>
						</Card>
					</div>

					<Card title="Installs per day" note="UTC days. An install is active on a day it sent a ping.">
						<DailyChart days={data.daily} loading={loading} />
					</Card>

					<div className="grid grid-3">
						<Card title="Versions" note="Latest version per active install">
							<BarList label="Installs by version" items={stats.versions} total={activeInWindow} limit={6} />
						</Card>
						<Card title="Operating system">
							<BarList label="Installs by operating system" items={stats.os} total={activeInWindow} />
						</Card>
						<Card title="Architecture">
							<BarList label="Installs by architecture" items={stats.arch} total={activeInWindow} />
						</Card>
					</div>

					<div className="grid grid-2">
						{features && <GroupCard group={features} active={activeInWindow} />}
						{capabilities && <GroupCard group={capabilities} active={activeInWindow} />}
					</div>

					<Card
						title="Pages opened"
						note={
							stats.pages.reporting > 0
								? `${formatCount(stats.pages.reporting)} of ${formatCount(activeInWindow)} active installs report the pages they open`
								: 'No install reports the pages it opens yet.'
						}
						actions={
							<Link to={`/pages?days=${days}`} className="btn btn-sm">
								All pages
							</Link>
						}
					>
						{stats.pages.reporting > 0 ? (
							<BarList
								label="Most opened pages"
								items={stats.pages.opened.map((page) => ({ name: page.name, installs: page.installs, known: page.known }))}
								total={stats.pages.reporting}
								limit={6}
								format={pageLabel}
							/>
						) : (
							<p className="empty">Nothing yet.</p>
						)}
					</Card>

					{metrics && <GroupCard group={metrics} active={activeInWindow} />}

					{others.length > 0 && (
						<>
							<h2 className="section-label">Other groups</h2>
							<div className="grid grid-2 grid-top">
								{others.map((group) => (
									<GroupCard key={group.name} group={group} active={activeInWindow} />
								))}
							</div>
						</>
					)}
				</div>
			)}
			{!stats && loading && <p className="empty">Loading…</p>}
		</>
	);
}
