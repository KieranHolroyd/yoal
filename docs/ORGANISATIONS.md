# Yoal — Multiple organisations

Status: **agreed and built 2026-11-29 (D273–D281, migration 0148).** Every phase, M0–M4, is in.
Proposals are **O1–O14**; phases are **M0–M4** (§9).
Sections describe the target design in the present tense. "Today" in §1 is the pre-build baseline,
verified on 2026-11-29; §9 has the current status.

Related: [IAM.md](./IAM.md) I5 (active org and switcher, built) and §8; [DESIGN.md](./DESIGN.md)
§6.2; [QUOTAS.md](./QUOTAS.md); [OPERATIONS.md](./OPERATIONS.md) (`project.transfer`);
[CAPACITY.md](./CAPACITY.md) §5.2 (dedicated pools per org, not in this plan). Decisions it builds
on: D9, D10, D29, D32, D102, D129, D140, D168.

## 0. Why

The schema has been multi-tenant since D9 and the header switcher shipped with IAM I5, but an
organisation can't be made, left, handed over or removed, and several surfaces still pick "the
first membership". Orgs are meant to hold **people the operator doesn't fully trust**, so the
lifecycle needs the same guard rails as projects (trash, purge, audit) plus a way for the operator
to stop a tenant.

Answers that shaped this plan (2026-11-29):

| Question | Answer |
|---|---|
| Who creates orgs? | Platform admins always. Everyone else only when a platform policy allows it (off by default), up to a per-user limit. |
| What are orgs for? | Hosting other people. Isolation matters more than convenience. |
| How does delete work? | Suspend at once, then purge after a 7-day grace period that the owner or a platform admin can cancel. |
| What's in scope? | The lifecycle, the single-org fixes, a platform Organisations page and moving projects between orgs. |

## 1. Where things stand

| Area | Today | Gap |
|---|---|---|
| Creation | The setup wizard (`claimSetup`), `ensurePersonalOrg` (first user or `openSignup`), invitations. Better Auth `allowUserToCreateOrganization: false`, `organizationLimit: 10`. | No route, no UI, no policy. |
| Better Auth endpoints | `/organization/delete`, `/organization/leave`, `/organization/update` and `/organization/create` are reachable. | An owner can `POST /api/auth/organization/delete`, which removes the org row and orphans every Yoal row keyed by it. |
| Org resolution | Sessions use `activeOrganizationId` (I5). | MCP (`principalFromMcp`), step-up (`LIMIT 1` with no order), operation resume (`rehydrate`), `userHasOrgPermission` and the access-key fallback still use the **first membership**. A run started in a second org can't resume. |
| MCP consent | Scopes only. | No org choice; the token works in whichever org is first. |
| Rename | Name and slug, owners and admins. The code comment says the slug is display-only. | The registry namespace **is** the org slug (`registry.ts`), so a rename breaks pulls. |
| Delete, leave, transfer | `org:delete` and `org:transfer` exist in the catalog (step-up `always`). | No implementation. |
| Suspension | None. | An operator can't stop a tenant without deleting rows by hand. |
| Platform view | Nothing lists orgs. | No Organisations page. |
| Project transfer | Listed in OPERATIONS.md as future work. | Not built. |
| Hostnames | Project slugs are unique across the install (`takenSlugs`), and hosts are `<slug>.<contentDomain>`. | First come, first served. That's acceptable; reserved words already apply (`RESERVED_SLUGS`). |

## 2. Summary

| # | What | Why |
|---|---|---|
| O1 | **Yoal owns the org lifecycle.** Better Auth's `/organization/create`, `/update`, `/delete` and `/leave` paths are closed (`disabledPaths`), and Yoal routes do each one with its own checks and audit. | Better Auth's delete orphans 129 tables of org rows. |
| O2 | **One org-resolution rule.** A principal's org is always explicit: the session's active org, the key's bound org, the MCP grant's org, or the operation's stored org. Membership is checked **in that org**. With nothing explicit, it's the last-used org, else none. `readMembership` (first membership) is removed. | First-membership fallbacks act in the wrong org for anyone in two orgs. |
| O3 | **MCP consent picks the org.** The consent screen lists the caller's orgs (default: the active one) and stores the choice per user and client in `mcp_grant_orgs`. `principalFromMcp` resolves in that org and refuses if membership has gone. | A token must not change org when someone joins another one. |
| O4 | **An org state row.** `org_state` (migration 0148) holds `status` (`active`, `suspended`, `deleting`), who made it and how, the suspension reason and actor, and `delete_requested_at`/`purge_at`. A missing row means `active`, so existing orgs need no backfill. | Better Auth's `organization` table is not Yoal's to extend. |
| O5 | **Creating an org.** `POST /api/v1/orgs` from a dashboard session. A platform admin may always create one, optionally for someone else: Yoal then invites that address as owner, and the admin isn't added. Anyone else may create one only while the `orgs.self_service` policy is on, and owns at most `orgs.max_owned_per_user` (default 3). The creator becomes owner, gets the member binding, and is switched to the new org. A new org starts on the `orgs.default_quotas` template. | Self-service is a platform choice (DESIGN §6.2). Default quotas stop a new tenant from claiming the whole fleet. |
| O6 | **Leaving an org.** Any member may leave from a session, except the last owner. Their bindings go with them (`removeUserBindings`), their access keys for that org are revoked, and their session moves to another membership. | Today the only way out is for an admin to remove you. |
| O7 | **Transferring ownership.** An owner promotes another existing member to owner (`org:transfer`, step-up `always`) and is demoted to admin. Leaving afterwards is a separate, deliberate step. | It's the safe handover. An org always keeps an owner. |
| O8 | **Deleting an org.** An owner confirms by typing the slug (`org:delete`, step-up `always`, session only). The org becomes `deleting` with `purge_at = now + trash window` (7 days, the D29 project window), and every suspension effect (O10) applies at once. The owner or a platform admin can cancel until then. A platform admin can purge at once. The config export (Settings → Export) stays readable to owners while the org is `deleting`. The `platform` key org can't be deleted. | Matches the project trash. A mistake or a hijacked owner session can be undone. |
| O9 | **Purging an org.** `OrgPurgeService` runs as `system:org-purge`. It purges every project through `ProjectService.purgeRow`, then each org resource through its own service (`delete` then `purgeNow`: databases, storage, brokers, Kubernetes, user pools, email domains, registry repositories, cloud shells, app volumes), so node-side data is removed by the existing purge queues. Next it deletes the remaining rows from an explicit table manifest, then the Better Auth `invitation`/`member`/`organization` rows, and finally `org_keys` (crypto-shredding anything missed). A guard test fails when a migration adds an `org_id` table that the manifest doesn't name or exempt. The org's own audit rows go; one `org.purge` row is kept at platform scope. | One cascade that reuses each service's teardown, and can't silently miss a table. |
| O10 | **Suspending an org.** A platform admin suspends with a reason, and unsuspends. While an org is `suspended` or `deleting`: (a) its members can still sign in, but every principal in that org is refused with `org_suspended`, apart from the reads the suspended screen needs (org name, status, reason, export); (b) keys, MCP tokens, workload and pipeline tokens for the org are refused; (c) desired state drops the org's routes, workloads, functions, jobs and runners, so its hosts stop answering and its compute stops; (d) builds, pipeline runs and deploys are refused; (e) public database listeners and public storage routes are withdrawn. Databases, storage and brokers keep running privately so nothing is lost and an export still works. | Operators need a stop button for a tenant that isn't "delete". |
| O11 | **The platform Organisations page.** Settings → Platform → Organisations, behind the new `platform:orgs` permission (held by `platform-admin`). It lists every org with status, owners, member, project and database counts, created date and usage. Opening one shows its members and quotas and offers create, suspend or unsuspend, cancel deletion and purge now. Org-lifecycle settings (`orgs.self_service`, `orgs.max_owned_per_user`, `orgs.default_quotas`) live on the same page. REST: `/api/v1/platform/orgs`. Writes need a session. MCP gets read-only `list_organizations` for platform admins. | An operator hosting other people must see who is on the install. |
| O12 | **Moving a project to another org.** `POST /api/v1/projects/:slug/transfer {orgId}` from a session, with step-up. It needs `project:delete` on the project and `project:create` in a target org the caller belongs to, and the target's project quota. In one transaction it moves the project and its project-owned rows, re-seals its secrets and env with the target org's key, and moves custom domains. Databases, storage, brokers and app volumes attached **only** to this project move with it, re-sealed. A resource that is also attached elsewhere blocks the move, and the error lists it. Project-scope bindings, share links and access-policy links are cleared and listed in the result. Audit rows go to both orgs. Registry images that the retained deployments reference are copied into the target's namespace first; if a copy fails, nothing moves. | OPERATIONS.md has listed `project.transfer` since multi-org was planned. |
| O13 | **Renaming the slug while it names registry repositories.** The slug can't change while the org owns registry repositories. The error says to delete them or keep the slug. | Pulls resolve by slug, and a silent break is worse than a refusal. A 30-day alias is a later option. |
| O14 | **Reserved and unique org slugs.** Org slugs follow the project slug rules, including `RESERVED_SLUGS`, and are unique install-wide. A new org gets a slug derived from its name, with a suffix if that's taken. | A tenant can't take `platform`, `admin` or `registry` as its registry namespace. |

## 3. Data model

```sql
-- 0148_org_lifecycle.sql
CREATE TABLE org_state (
  org_id              TEXT PRIMARY KEY,           -- Better Auth organization.id
  status              TEXT NOT NULL DEFAULT 'active',  -- active | suspended | deleting
  created_by          TEXT,                        -- user id, NULL for pre-0148 orgs
  created_via         TEXT,                        -- setup | self-service | platform | open-signup
  suspended_at        INTEGER,
  suspended_by        TEXT,
  suspended_reason    TEXT,
  delete_requested_at INTEGER,
  delete_requested_by TEXT,
  purge_at            INTEGER,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX org_state_purge ON org_state (status, purge_at);

CREATE TABLE mcp_grant_orgs (
  user_id    TEXT NOT NULL,
  client_id  TEXT NOT NULL,
  org_id     TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_id)
);
```

Policies are rows in `settings`: `orgs.self_service` (`0`/`1`), `orgs.max_owned_per_user`
(integer) and `orgs.default_quotas` (the `quotaUpdateSchema` JSON).

## 4. Resolution (O2, O3)

```
session        → activeOrganizationId, membership checked in it
access key     → key.org_id, membership of the key's owner checked in it (service accounts: the SA's org)
MCP token      → mcp_grant_orgs(user, client), else the last-used org; membership checked
operation      → the stored principal's org; the actor must still be a member of *that* org
step-up        → the session's active org
nothing given  → user.lastOrganizationId if still a member, else none (never "first by createdAt")
```

`resolveMembership(sqlite, userId)` becomes `membershipIn(sqlite, orgId, userId)` plus
`preferredOrg(sqlite, userId)`. The bootstrap/open-signup personal-org path is unchanged.

Every resolved principal then passes the **org-state gate**: an org that is `suspended` or
`deleting` yields a principal that holds only `org:read` and the export read (O10a), and
`principal.orgStatus` is set so the layout can show the suspended screen.

## 5. Lifecycle (O5–O9)

| Action | Who | Credential | Step-up | Audit |
|---|---|---|---|---|
| Create | platform admin; anyone while `orgs.self_service` is on | session | none | `org.create` (in the new org and at platform) |
| Rename | `org:update` | session | none | `org.rename` |
| Leave | any member except the last owner | session | none | `org.leave` |
| Transfer | `org:transfer` | session | always | `org.transfer` |
| Delete | `org:delete` | session | always | `org.delete` |
| Cancel delete | `org:delete` or `platform:orgs` | session | none | `org.restore` |
| Purge now | `platform:orgs`, org already `deleting` | session | always | `org.purge` (platform) |
| Suspend / unsuspend | `platform:orgs` | session | none | `org.suspend` / `org.unsuspend` |

The maintenance sweep calls `orgs.purgeExpired()` next to `projects.purgeExpired()`.

A member whose active org becomes `deleting`, or who leaves it, moves to their next membership on
the next request. With none left, they get the "no organisation" screen. It offers **Create
organisation** when policy allows, and otherwise says to ask for an invitation.

## 6. Suspension (O10)

Suspension acts in four places:

1. **The principal.** The gate in §4 means no service needs its own check.
2. **Desired state.** `DesiredStateContext` loads the set of non-active org ids once per build.
   Route, workload, function, job, runner, public-database and public-storage builders skip rows
   in those orgs, using the same join they already use for `projects.deleted_at`.
3. **Machine tokens.** Workload, STS, pipeline-job and registry tokens carry an org; the verifier
   refuses one whose org isn't `active`.
4. **Schedulers.** Cron, job runs, pipeline dispatch and builds go through the principal, so they
   are covered by (1). Scheduled triggers that use a system principal check `orgs.isActive(orgId)`.

Unsuspending removes the gate and bumps `state_version`. Agents converge on their next pull.

## 7. Moving a project (O12)

The order:

1. Check the request: the caller's membership and permissions in both orgs, the target quota and
   status, exclusive attachments, and that the project isn't in the trash.
2. Copy registry tags that the retained deployments reference from `<src-slug>/…` to
   `<dst-slug>/…`, and rewrite those image refs.
3. In one SQLite transaction:
   - Update `org_id` on the project-owned tables (`projectOwnedTables` plus domains) and on the
     exclusively attached resources.
   - Re-seal every sealed column in those rows: open with the source org key, seal with the target.
   - Delete the project-scope bindings and share links.
   - Pause the source org's cron schedules that target the project or a service moving with it
     ([CRON.md](./CRON.md) §6); the plan lists them under what is cleared.
   - Bump `state_version`.
4. Write audit rows: `project.transfer.out` in the source org and `project.transfer.in` in the
   target.

The sealed columns are listed in one manifest next to `projectOwnedTables`. A test seals a value in
every listed column and checks it opens under the target key after a transfer.

## 8. Surfaces

| Surface | What |
|---|---|
| REST | `POST /api/v1/orgs`, `POST /api/v1/org/leave`, `POST /api/v1/org/transfer`, `POST /api/v1/org/delete`, `POST /api/v1/org/restore`, `GET/POST /api/v1/platform/orgs[/:id[/suspend\|unsuspend\|restore\|purge]]`, `GET/PUT /api/v1/platform/orgs/policy`, `POST /api/v1/projects/:slug/transfer` |
| Dashboard | Switcher: **Create organisation**. Settings → General: leave, transfer ownership, delete (danger zone), and a "scheduled for deletion" banner with Cancel. A suspended-org screen. Settings → Platform → Organisations. Project settings: **Move to another organisation**. MCP consent: an org picker. |
| CLI | `yoal org list` and `yoal org switch` (a CLI key is bound to one org, and lifecycle writes need a dashboard session) |
| MCP | `list_organizations` (platform admins, read-only). Lifecycle writes stay session-only (§12.4 of CLUSTERING; MCP surface rules). |

## 9. Phases

| Phase | Proposals | Ships | Status |
|---|---|---|---|
| **M0 Safety and resolution** | O1, O2, O3, O13, O14 | Closed Better Auth paths, one resolution rule, the MCP org picker, slug guards | Built (D274, D277) |
| **M1 Lifecycle** | O4–O9 | `org_state`, create/leave/transfer/delete/restore/purge, the General page, the switcher entry | Built (D273, D276, D278) |
| **M2 Suspension** | O10 | The principal gate, desired-state filtering, the token checks, the suspended screen | Built (D275) |
| **M3 Platform page** | O11 | Settings → Organisations, policy settings, `platform:orgs`, MCP read | Built (D281 for MCP) |
| **M4 Project transfer** | O12 | The route, the registry copy, the re-seal manifest, the project settings action | Built (D279) |

What is built, and where:

- `packages/core/src/org-lifecycle.ts` (`core.orgs`) and `org-purge-manifest.ts` (with its guard
  test); the suspension ceiling in `iam/service.ts`; the org-active check in `quota.ts`; desired
  state in `desired-state/context.ts`, `workloads.ts`, `cloud-shells.ts`,
  `database-public-access.ts`, `storage-instances.ts` and `kubernetes.ts`.
- `packages/core/src/project-transfer.ts` (`core.projectTransfers`) with its manifest and guard
  test; `SecretService.resealText`/`reencrypt`; `RegistryService.copyRepositoryAsSystem`.
- REST: everything in §8. Dashboard: the switcher's Create organisation, the banner, Settings →
  General's membership and ownership section, Settings → Organisations (platform group),
  `/no-organisation`, and a project's Danger zone → Move to another organisation. MCP:
  `list_organizations`.
- Tests: `org-lifecycle.test.ts`, `org-purge-manifest.test.ts`, `project-transfer.test.ts`,
  `orgs.test.ts`, the copy case in `registry.test.ts`, the suspension case in `core.test.ts`, and
  `apps/control-plane/tests/orgs.e2e.ts` (36 checks against a dev server, a real move included).

Differences from the proposals above, as built:

- Suspension leaves Kubernetes clusters running, like databases (they hold state); only their API
  and ingress hosts are withdrawn. An owner keeps `org:delete` while suspended, so a tenant can
  always ask for their data to be removed.
- Machine tokens (O10b) are covered by the IAM ceiling and the quota checks instead of a separate
  verifier check.
- Default quotas are a `settings` row (`org_default_quotas`), not a policy field.
- Sealed columns are not listed one by one (§7): every text value in a moved row is scanned, and a
  token that opens with the source org's key (AES-GCM, so nothing else can) is sealed again with
  the target's. `secrets` rows are re-encrypted separately. Append-only history (logs, scale
  events, usage) only changes `org_id`.
- A move is blocked, with the reason, by a user pool, a GitHub runner, an event rule into a moving
  queue, storage replication, a resource another project also uses, a name already taken in the
  target, the target's quotas, the trash, or a node move in flight. Releases are remapped to the
  target's row for the same content hash. A database's backup target in the source org falls back
  to the platform default. The workload identity becomes a new service account in the target.
- There is no `yoal project transfer`: a CLI key is bound to one org, and a move needs a session.
- A purge gives up waiting for nodes `ORG_PURGE_ABANDON_DAYS` (3) after it started, or when a
  platform admin presses Finish purge now; what a node never confirmed is listed as left behind,
  with its node, for removal by hand (D280).

## 10. Not in this plan

- Dedicated nodes or pools per org (CAPACITY.md §5.2, Q7).
- Billing. Quotas and showback stay as in QUOTAS.md.
- Moving a database, storage instance or broker between orgs on its own, outside a project move.
- Org-namespaced hostnames (`<project>.<org>.<contentDomain>`).
- Impersonating an org from the platform page.
