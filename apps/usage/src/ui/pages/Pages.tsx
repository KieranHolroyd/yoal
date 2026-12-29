import { useEffect, useState } from 'react';
import { ApiError, formatCount, formatPercent, getJson, pageLabel, pageSection, relativeTime, type Overview as OverviewData } from '../api.ts';
import { BarList, NameFlag } from '../charts.tsx';
import { Card, Notice, PageHead, Segmented } from '../components.tsx';
import { useRouter } from '../router.tsx';
import { WINDOWS } from './Overview.tsx';

/**
 * Which dashboard pages installs open (D526). Each install reports, per page, how often it was
 * opened and on how many days in the 30 days before its ping; this view takes each install's latest
 * ping in the window. The list of pages nobody opens is the point: it says what to merge, move or
 * drop from the menus. Installs that send no page counts are left out, not counted as zero.
 */
export function Pages({ onUnauthorized }: { onUnauthorized: () => void }) {
	const { search, navigate } = useRouter();
	const days = Number(search.get('days')) || 30;
	const [data, setData] = useState<OverviewData | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		getJson<OverviewData>(`/api/v1/overview?days=${days}`)
			.then((result) => !cancelled && (setData(result), setError(null)))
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
	const pages = stats?.pages;
	const active = stats ? stats.os.reduce((sum, row) => sum + row.installs, 0) : 0;
	const sections = ['Main menu', 'Settings', 'One thing'] as const;

	return (
		<>
			<PageHead
				title="Pages opened"
				lede={
					stats
						? `Updated ${relativeTime(stats.generatedAt)}. Each install counts the 30 days before its latest ping in the window. No URL, name or person is ever sent, only a total per page.`
						: 'Which dashboard pages self-hosted installs open.'
				}
				actions={<Segmented label="Time window" value={days} options={WINDOWS} onChange={(value) => navigate(`/pages?days=${value}`, { replace: true })} />}
			/>
			{error && <Notice kind="error">{error}</Notice>}
			{pages && pages.reporting === 0 && (
				<Notice kind="warn">
					No install in this window reports the pages it opens. Older releases do not send them; they are counted as not reporting, never as zero.
				</Notice>
			)}
			{pages && stats && (
				<div className={loading ? 'loading' : ''} style={{ display: 'contents' }}>
					<div className="tiles">
						<Card className="hero">
							<div className="tile-label">Installs reporting pages</div>
							<div className="tile-value">{formatCount(pages.reporting)}</div>
							<div className="tile-note">
								{formatPercent(pages.reporting, active)} of {formatCount(active)} active installs
							</div>
						</Card>
						<Card>
							<div className="tile-label">Pages opened</div>
							<div className="tile-value">{formatCount(pages.opened.length)}</div>
							<div className="tile-note">By at least one install</div>
						</Card>
						<Card>
							<div className="tile-label">Never opened</div>
							<div className="tile-value">{formatCount(pages.unopened.length)}</div>
							<div className="tile-note">Of the pages the dashboard counts</div>
						</Card>
						<Card>
							<div className="tile-label">Openings</div>
							<div className="tile-value">{formatCount(pages.opened.reduce((sum, page) => sum + page.opens, 0))}</div>
							<div className="tile-note">Across reporting installs</div>
						</Card>
					</div>

					{pages.reporting > 0 && (
						<>
							<Card title="Never opened" note="Pages no reporting install opened in the 30 days before its ping. Candidates to merge, move or drop.">
								{pages.unopened.length === 0 ? (
									<p className="empty">Every page was opened by at least one install.</p>
								) : (
									sections.map((section) => {
										const keys = pages.unopened.filter((key) => pageSection(key) === section);
										if (keys.length === 0) return null;
										return (
											<div key={section}>
												<p className="section-label">{section}</p>
												<ul className="chip-list" aria-label={`${section} pages never opened`}>
													{keys.map((key) => (
														<li key={key} title={key}>
															{pageLabel(key)}
														</li>
													))}
												</ul>
											</div>
										);
									})
								)}
							</Card>

							<Card title="Share of installs" note="Share of reporting installs that opened each page">
								<BarList
									label="Pages by share of reporting installs"
									items={pages.opened.map((page) => ({ name: page.name, installs: page.installs, known: page.known }))}
									total={pages.reporting}
									limit={15}
									format={pageLabel}
								/>
							</Card>

							<Card title="Every page opened" note="Openings are totals; days is the median number of days each install opened it, out of 30">
								<div className="table-wrap">
									<table>
										<thead>
											<tr>
												<th>Page</th>
												<th>Part</th>
												<th className="num">Installs</th>
												<th className="num">Openings</th>
												<th className="num">Median days</th>
											</tr>
										</thead>
										<tbody>
											{pages.opened.map((page) => (
												<tr key={page.name}>
													<td title={page.name}>
														{pageLabel(page.name)}
														<NameFlag item={page} total={pages.reporting} />
													</td>
													<td>{pageSection(page.name)}</td>
													<td className="num">
														{formatCount(page.installs)} <small className="muted">{formatPercent(page.installs, pages.reporting)}</small>
													</td>
													<td className="num">{formatCount(page.opens)}</td>
													<td className="num">{page.medianDays.toLocaleString('en')}</td>
												</tr>
											))}
										</tbody>
									</table>
								</div>
							</Card>
						</>
					)}
				</div>
			)}
			{!stats && loading && <p className="empty">Loading…</p>}
		</>
	);
}
