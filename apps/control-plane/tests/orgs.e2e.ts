/**
 * End-to-end test for multiple organisations (docs/ORGANISATIONS.md). Run against a dev server
 * started with YOAL_DEV_PASSWORD_LOGIN=1 and a fresh data dir:
 *   YOAL_BASE=http://localhost:5199 bun tests/orgs.e2e.ts
 *
 * Covers: Better Auth's org lifecycle endpoints are closed, a platform admin creates an org for
 * someone else, that person signs up, accepts and owns it, the switcher's org list, MCP consent
 * org binding, suspension (read-only, then back), transfer, leave, delete → cancel → delete,
 * purge, and the reserved slug afterwards.
 */
export {};

const BASE = process.env.YOAL_BASE ?? 'http://localhost:5199';
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
const check = (name: string, ok: boolean, detail?: string) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

/** One browser: its own cookie jar. */
function browser() {
	const jar = new Map<string, string>();
	const remember = (res: Response) => {
		for (const cookie of res.headers.getSetCookie()) {
			const [pair] = cookie.split(';');
			const [key, ...value] = pair!.split('=');
			jar.set(key!.trim(), value.join('='));
		}
	};
	const cookieHeader = () => [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
	return async function http(path: string, init: RequestInit = {}) {
		const res = await fetch(new URL(path, BASE), {
			redirect: 'manual',
			...init,
			headers: { origin: BASE, cookie: cookieHeader(), ...(init.headers ?? {}) },
		});
		remember(res);
		return res;
	};
}
const post = (body: unknown) => ({
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify(body),
});
const body = async (res: Response) => (await res.json().catch(() => ({}))) as any;

const suffix = Date.now().toString(36);
const admin = browser();
const alice = browser();
const aliceEmail = `alice-${suffix}@yoal.test`;

// 1. The first user is the owner and platform admin.
const signUp = await admin('/api/auth/sign-up/email', post({ email: `admin-${suffix}@yoal.test`, password: 'correct horse battery staple', name: 'Admin' }));
check('admin sign-up', signUp.status === 200, `status ${signUp.status}`);

// 2. Better Auth's own lifecycle endpoints are closed (O1).
for (const path of ['/api/auth/organization/delete', '/api/auth/organization/create', '/api/auth/organization/leave', '/api/auth/organization/update']) {
	const res = await admin(path, post({ organizationId: 'x', name: 'x', slug: 'x' }));
	check(`${path} is closed`, res.status === 404, `status ${res.status}`);
}

// 3. A platform admin creates an org for Alice: she is invited as owner, the admin is not a member.
const created = await admin('/api/v1/platform/orgs', post({ name: `Client ${suffix}`, slug: `client-${suffix}`, ownerEmail: aliceEmail }));
const org = await body(created);
check('platform create for someone else', created.status === 201 && org.invitation?.email === aliceEmail, `${created.status} ${JSON.stringify(org)}`);
const list = await body(await admin('/api/v1/platform/orgs'));
const listed = list.orgs?.find((item: any) => item.id === org.id);
check('platform list shows the pending owner', listed?.pendingOwnerEmail === aliceEmail, JSON.stringify(listed));
const reserved = await admin('/api/v1/platform/orgs', post({ name: 'Registry', slug: 'registry' }));
check('reserved slug refused', reserved.status === 422 || reserved.status === 400, `status ${reserved.status}`);

// 4. Alice signs up (the invitation lets her), accepts and lands in her org.
const aliceUp = await alice('/api/auth/sign-up/email', post({ email: aliceEmail, password: 'correct horse battery staple', name: 'Alice' }));
check('invited owner can sign up', aliceUp.status === 200, `status ${aliceUp.status}`);
const accepted = await alice('/api/auth/organization/accept-invitation', post({ invitationId: org.invitation.id }));
check('owner accepts the invitation', accepted.status === 200, `status ${accepted.status}`);
const aliceOrgs = await body(await alice('/api/v1/orgs'));
check('alice belongs to the new org as owner', aliceOrgs.orgs?.some((item: any) => item.id === org.id && item.role === 'owner'), JSON.stringify(aliceOrgs.orgs));
check('self-service is off for alice', aliceOrgs.allowance?.allowed === false, JSON.stringify(aliceOrgs.allowance));
await alice('/api/v1/org/switch', post({ organizationId: org.id }));
const project = await alice('/api/v1/projects', post({ name: `web-${suffix}`, slug: `web-${suffix}` }));
check('owner can create a project', project.status === 200 || project.status === 201, `status ${project.status}`);

// 5. MCP consent binds the grant to an org she belongs to, and refuses one she doesn't.
const consentOk = await alice('/api/v1/org/mcp-consent', post({ clientId: 'client_e2e', organizationId: org.id }));
check('consent org recorded', consentOk.status === 200, `status ${consentOk.status}`);
const adminOrgId = (await body(await admin('/api/v1/orgs'))).orgs?.[0]?.id;
const consentBad = await alice('/api/v1/org/mcp-consent', post({ clientId: 'client_e2e', organizationId: adminOrgId }));
check('consent for a foreign org refused', consentBad.status === 403, `status ${consentBad.status}`);

// 6. Suspension: read-only for the tenant, then back.
const suspended = await admin(`/api/v1/platform/orgs/${org.id}/suspend`, post({ reason: 'e2e check' }));
check('platform suspends', suspended.status === 200 && (await body(suspended)).status === 'suspended', `status ${suspended.status}`);
const refused = await alice('/api/v1/projects', post({ name: `two-${suffix}`, slug: `two-${suffix}` }));
const refusedBody = await body(refused);
check('writes refused while suspended', refused.status === 403, `${refused.status} ${refusedBody.error}`);
const reads = await alice('/api/v1/projects');
check('reads still work while suspended', reads.status === 200, `status ${reads.status}`);
const aliceSuspend = await alice(`/api/v1/platform/orgs/${org.id}/unsuspend`, post({}));
check('a tenant cannot unsuspend', aliceSuspend.status === 403, `status ${aliceSuspend.status}`);
await admin(`/api/v1/platform/orgs/${org.id}/unsuspend`, post({}));
const again = await alice('/api/v1/projects', post({ name: `two-${suffix}`, slug: `two-${suffix}` }));
check('writes work after unsuspend', again.status === 200 || again.status === 201, `status ${again.status}`);

// 7. The last owner cannot leave.
const leave = await alice('/api/v1/org/leave', post({}));
check('the last owner cannot leave', leave.status === 409, `status ${leave.status}`);

// 8. Delete needs the slug; cancel works; delete again, then a platform purge.
const wrong = await alice('/api/v1/org/delete', post({ confirmSlug: 'nope' }));
check('delete needs the slug', wrong.status === 422 || wrong.status === 400, `status ${wrong.status}`);
const deleting = await alice('/api/v1/org/delete', post({ confirmSlug: `client-${suffix}` }));
check('owner schedules deletion', deleting.status === 200 && (await body(deleting)).status === 'deleting', `status ${deleting.status}`);
const restored = await alice('/api/v1/org/restore', post({}));
check('owner cancels deletion', restored.status === 200 && (await body(restored)).status === 'active', `status ${restored.status}`);
await alice('/api/v1/org/delete', post({ confirmSlug: `client-${suffix}` }));
const purged = await admin(`/api/v1/platform/orgs/${org.id}/purge`, post({}));
const purgedBody = await body(purged);
check('platform purge finishes', purged.status === 200 && purgedBody.status === 'purged', `${purged.status} ${JSON.stringify(purgedBody)}`);
// Dev password login is open signup, so Alice also has a personal org; the purged one is gone and
// her session moved off it. With no org left she would be sent to /no-organisation instead.
const afterOrgs = await body(await alice('/api/v1/orgs'));
check(
	'the purged org is gone from her list and session',
	Array.isArray(afterOrgs.orgs) && !afterOrgs.orgs.some((item: any) => item.id === org.id) && afterOrgs.activeOrgId !== org.id,
	JSON.stringify(afterOrgs),
);
const overview = await alice('/overview');
const expected = afterOrgs.orgs.length === 0 ? 303 : 200;
check('the dashboard still opens for her', overview.status === expected, `${overview.status} ${overview.headers.get('location')}`);
const reuse = await admin('/api/v1/platform/orgs', post({ name: 'Again', slug: `client-${suffix}` }));
check('a purged slug stays reserved', reuse.status === 409, `status ${reuse.status}`);

// 9. Move a project between two orgs the admin owns (O12), with a project secret.
const second = await body(await admin('/api/v1/platform/orgs', post({ name: `Second ${suffix}`, slug: `second-${suffix}` })));
await admin('/api/v1/org/switch', post({ organizationId: adminOrgId }));
const moving = await admin('/api/v1/projects', post({ name: `mover-${suffix}`, slug: `mover-${suffix}` }));
check('a project to move', moving.status === 201 || moving.status === 200, `status ${moving.status}`);
const movingProject = await body(moving);
const envSet = await admin('/api/v1/secrets', post({ name: 'API_KEY', value: 'hunter2', projectId: movingProject.id }));
check('a project secret to carry over', envSet.status === 201, `status ${envSet.status}`);
const dry = await body(await admin(`/api/v1/projects/mover-${suffix}/transfer`, post({ orgId: second.id, dryRun: true })));
check('the dry run has no blockers', Array.isArray(dry.blockers) && dry.blockers.length === 0, JSON.stringify(dry.blockers));
const movedRes = await admin(`/api/v1/projects/mover-${suffix}/transfer`, post({ orgId: second.id }));
const moved = await body(movedRes);
check('the project moves', movedRes.status === 200 && moved.moved === true, `${movedRes.status} ${JSON.stringify(moved).slice(0, 200)}`);
check('its secret was re-encrypted', moved.resealed >= 1, `resealed ${moved.resealed}`);
const goneHere = await admin(`/api/v1/projects/mover-${suffix}`);
check('it is gone from the old org', goneHere.status === 404, `status ${goneHere.status}`);
await admin('/api/v1/org/switch', post({ organizationId: second.id }));
const thereNow = await admin(`/api/v1/projects/mover-${suffix}`);
check('it is in the new org', thereNow.status === 200, `status ${thereNow.status}`);
const listedNew = await body(await admin('/api/v1/platform/orgs'));
check('MCP-visible org list sees both orgs', listedNew.orgs?.some((o: any) => o.id === second.id && o.projects === 1), JSON.stringify(listedNew.orgs?.find((o: any) => o.id === second.id)));

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length > 0 ? 1 : 0);
