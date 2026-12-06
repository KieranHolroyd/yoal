import { createDb } from '@yoal/db';
import { SqliteLogStore } from './sqlite-store.ts';
import type { LogReadBoundary, LogStoreRead } from './types.ts';
const N = Number(process.env.N ?? 1_000_000);
const { sqlite } = createDb({ path: process.env.DBPATH ?? ':memory:' });
const now = Date.now();
const DAY = 86_400_000;
for (const [id, org, slug] of [['prj_a','org_1','api'],['prj_b','org_1','web'],['prj_x','org_2','api2']] as const)
  sqlite.run(`INSERT INTO projects (id, org_id, slug, name, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'u', ?, ?)`, [id, org, slug, slug, now, now]);
const words = ['GET','POST','/v1/orders','/health','timeout','upstream','cache','miss','hit','user','login','payment','retry','ok','failed'];
let t0 = performance.now();
const ins = sqlite.prepare(`INSERT INTO log_records (org_id, scope_kind, scope_id, stream, source, severity_number, body, attributes, resource, project_id, ts, observed_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
sqlite.transaction(() => {
  for (let i = 0; i < N; i++) {
    const r = i % 10;
    const scope = r < 6 ? 'prj_a' : r < 8 ? 'prj_b' : 'prj_x';
    const org = scope === 'prj_x' ? 'org_2' : 'org_1';
    const ts = now - 7 * DAY + Math.floor((i / N) * 7 * DAY);
    const body = `${words[i % 15]} ${words[(i * 7) % 15]} ${words[(i * 13) % 15]} req=${i} ${i % 997 === 0 ? 'needle-xyz' : ''}`;
    ins.run(org, 'project', scope, 'site:api', 'access', i % 50 === 0 ? 17 : 9, body, '{"http.status":"200"}', '{}', scope, ts, ts);
  }
})();
console.log('seed', (performance.now() - t0).toFixed(0), 'ms');
sqlite.run('ANALYZE');
const store = new SqliteLogStore(sqlite);
const b: LogReadBoundary = { orgId: 'org_1', scopes: [{ kind: 'project', id: 'prj_a' }, { kind: 'project', id: 'prj_b' }], crossOrg: false };
const b1: LogReadBoundary = { orgId: 'org_1', scopes: [{ kind: 'project', id: 'prj_a' }], crossOrg: false };
const rd = (bd: LogReadBoundary, filter: any, span: number): LogStoreRead => ({ boundary: bd, ast: { filter, pipes: [] }, from: now - span, to: now });
async function time(label: string, fn: () => Promise<unknown>) {
  await fn(); const runs = 5; const s = performance.now(); for (let i = 0; i < runs; i++) await fn();
  console.log(label.padEnd(44), ((performance.now() - s) / runs).toFixed(2), 'ms');
}
await time('search 1 scope 15m', () => store.search(rd(b1, null, 15 * 60_000), { limit: 200, order: 'desc' }));
await time('search 1 scope 24h', () => store.search(rd(b1, null, DAY), { limit: 200, order: 'desc' }));
await time('search 1 scope 7d', () => store.search(rd(b1, null, 7 * DAY), { limit: 200, order: 'desc' }));
await time('search 2 scopes 24h', () => store.search(rd(b, null, DAY), { limit: 200, order: 'desc' }));
await time('search level>=error 24h', () => store.search(rd(b1, { type: 'field', field: { kind: 'builtin', name: 'level' }, op: 'gte', value: 'error' }, DAY), { limit: 200, order: 'desc' }));
await time('search text needle-xyz 7d', () => store.search(rd(b1, { type: 'text', value: 'needle-xyz', phrase: false }, 7 * DAY), { limit: 200, order: 'desc' }));
await time('search text timeout 24h', () => store.search(rd(b1, { type: 'text', value: 'timeout', phrase: false }, DAY), { limit: 200, order: 'desc' }));
await time('histogram 1 scope 24h', () => store.histogram(rd(b1, null, DAY), { buckets: 60 }));
await time('histogram 1 scope 7d', () => store.histogram(rd(b1, null, 7 * DAY), { buckets: 60 }));
const page1 = await store.search(rd(b1, null, DAY), { limit: 200, order: 'desc' });
await time('search page 2 (cursor) 24h', () => store.search(rd(b1, null, DAY), { limit: 200, order: 'desc', cursor: page1.cursor.older! }));
if (process.env.PLAN) {
  const { compileSourceWhere, compileSqliteFilter } = await import('./sqlite-compiler.ts');
  const { SQLITE_LOG_SOURCES } = await import('./sqlite-sources.ts');
  const src = SQLITE_LOG_SOURCES.find((s) => s.tag === 'lr')!;
  const w = compileSourceWhere(src, b1, compileSqliteFilter(null), { from: now - DAY, to: now })!;
  console.log(sqlite.query(`EXPLAIN QUERY PLAN ${w.sql} ORDER BY u.ts DESC, u.seq DESC LIMIT 201`).all(...w.params));
}
