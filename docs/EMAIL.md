# Yoal — Email (a self-hosted SES)

Status: **E1 (outbound) built 2026-11-07**, not yet exercised on the prod node (the PTR still has
to be set, §2). Decisions **D114–D120** in [DECISIONS.md](./DECISIONS.md); D114 amends D22.
Execution plan and what's left: [plan 24](./build-plan/plans/24-email.md). Receiving
(addresses, forwarding, the inbox, the spam filter, MCP tools; §6, D538–D540) was built 2026-12-31. Function and webhook actions for
inbound mail, the function binding and tenant webhooks (the rest of E2) are designed here but not built.

Yoal Email lets apps send and receive mail on their own domains: verified sending domains with
DKIM, a REST send API, SMTP submission, a `send_email` binding and an `email()` handler for
functions, inbound routing, a suppression list, bounce and complaint handling, delivery events and
signed webhooks. It is Amazon SES's job done on the user's own nodes, by **Yoal's own MTA
delivering straight to recipients' MX hosts**.

Everything tenant-facing goes through `packages/core` (`EmailService`); REST, MCP, CLI and the
dashboard (**Email** in the sidebar) stay thin surfaces, as with brokers (D111).

---

## 1. Goals and non-goals

**Goals**

- Send from `anything@<verified domain>` with DKIM, SPF and DMARC passing at Gmail, Outlook and
  Yahoo, through one HTTP call, plain SMTP or a function binding.
- Never deliver to an address that hard-bounced or complained. Pause a sender before it burns the
  shared IP, not after.
- Receive mail on verified domains: keep it to read in the dashboard, forward it to somebody's own
  mailbox, and later (§11, E2) route it to a function, a webhook or a bucket.
- One event stream (accepted → delivered / deferred / bounced / complained …) in the dashboard,
  ClickHouse and tenant webhooks.
- Optional and opt-in, like the telemetry store: an install that doesn't enable Email pays nothing.

**Non-goals (v1)**

- Real mailboxes: IMAP/POP, replying, folders, or keeping mail for good. The inbox (§6.4) is a place
  to look at what arrived, for 30 days. People who live in their mail forward it to their own.
- Marketing features: contact lists, campaigns, a template designer, open/click tracking (tracking
  is phase 3, §11).
- Dedicated IPs per org, IP warm-up automation across many IPs, or multi-region sending.
- Replacing the platform's own mail. Sign-in links, invites and alerts keep `YOAL_SMTP_*` (D22),
  so they still work when the mail node is down (§10).

---

## 2. Delivery reality (why this is harder than the rest of Yoal)

D22 rejected self-hosted delivery because mail from a fresh VPS IP lands in spam. Choosing our own
MTA (D114) means owning the things SES hides. The design makes each one explicit:

| Requirement | Who enforces it | Where |
|---|---|---|
| Port 25 egress allowed by the provider (Scaleway: security group "Enable SMTP", after KYC) | Operator, checked by preflight | §3.3 |
| Forward-confirmed reverse DNS: the IP's PTR names the HELO host and that host resolves back to the IP | Operator sets the PTR at the provider; Yoal publishes the A record and checks the round trip | §3.3 |
| IP not on major blocklists (Spamhaus, Barracuda, …) | Preflight + daily check, alert on listing | §3.3, §7.2 |
| DKIM on every message, aligned with `From:` | Yoal (per-domain keys, signed in the MTA) | §4 |
| SPF covering the sending IPs | Yoal publishes `_spf.<mailDomain>`; domains include it | §4.2 |
| DMARC record on the `From:` domain (Gmail/Yahoo bulk rules) | Domain owner; Yoal checks and suggests | §4.2 |
| TLS to recipient MX when offered; valid cert on our MX and submission ports | MTA; cert from Caddy | §3.2 |
| Bounce rate < 5 %, complaint rate < 0.3 % (Gmail's line) | Suppression + automatic pause per org | §7 |
| One-click unsubscribe (RFC 8058) on bulk mail | Sender (we pass headers through), optional helper in the send API | §5.1 |
| Gradual ramp on a new IP | Per-destination traffic shaping + org sandbox | §3.2, §7.3 |
| Escape hatch when port 25 is blocked or the IP is listed | Optional smarthost relay per destination (SES, any SMTP) | §3.4 |

Yoal cannot make a bad IP good. Preflight refuses to enable direct delivery until port 25, FCrDNS
and the blocklist check pass, and says which one failed.

---

## 3. Topology and the MTA

### 3.1 Placement: the mail node

The mail node is a platform setting (Email → Mail server, `settings` key `email.node_id`), not a
placement role: a platform admin picks one node whose agent advertises the `mail` capability, and
its public IPv4 (`email.ipv4`). That IP is its own setting because `nodes.public_address` is the
WireGuard upstream the edge proxies to, which the edge itself never has. Left blank, Yoal uses a
public IPv4 in the node's address, or for the edge the platform host's A record in the managed
Cloudflare zone (its origin, even when proxied), and otherwise asks. It never takes it from public
DNS (a proxied host answers with Cloudflare's IPs). Private, CGNAT and loopback ranges are refused. It runs the MTA and accepts SMTP on public
**25** (inbound MX, bounces, complaint reports), **587** (submission, STARTTLS) and **465**
(submission, implicit TLS). It must have a public IPv4 with a PTR record; IPv6 egress is off unless
its own PTR checks out (Gmail is strict on IPv6).

v1 supports **one** mail node, normally the edge. A homelab node behind residential IP space is
refused as a mail node (preflight's blocklist check catches PBL listings). More than one mail node,
weighted MX records and spool failover are a clustering phase (§11, E4).

Agents advertise a `mail` capability in the heartbeat (as `brokers` does); only those nodes can
be chosen. Desired state carries `mail` (generation + hostnames, no secrets) only for that node.

### 3.2 The engine: `yoal-mail`, Yoal's own MTA (D115)

The MTA is Yoal code: `packages/mail`, run as **`yoal-agent mail`** under its own unit,
`yoal-mail.service`. This is the studio pattern: the same signed binary as the agent, with its own
cgroup and sandbox, and the agent as its only client. It needs no new release artifact or upstream
pin. The protocol work comes from the nodemailer family (MIT / MIT-0, one maintainer, all mature):
`smtp-server` for the listeners, nodemailer's `SMTPConnection` for outbound, `mailauth` for DKIM
sign and verify, SPF and DMARC, and `mailparser` for inbound parsing. Yoal writes the rest.

| Part | What it does | Module |
|---|---|---|
| Listeners | Port 25 (bounces, complaints, receiving domains), 587 STARTTLS and 465 implicit TLS submission; TLS before AUTH; size, recipient and connection limits | `smtp.ts` |
| Policy | `authorizeSend` (§5.3) in-process, against the state the agent pushed; credentials checked against scrypt hashes | `policy.ts` |
| DKIM | Signs each message once, before it is spooled, with the `From:` domain's key | `dkim.ts` |
| Spool | `bun:sqlite` (WAL) plus one `.eml` file per message; "250 OK" only after both are fsynced | `spool.ts` |
| Scheduler | Per-recipient state, retries at 1, 5, 15, 30 min, then hourly, expiry after 3 days (`bounced`, class `expired`) | `queue.ts` |
| Delivery | MX lookup (null MX, A/AAAA fallback, priority order), one connection per destination host with reuse, all recipients for a domain in one transaction, opportunistic STARTTLS, HELO `mx1.<mailDomain>` | `deliver.ts` |
| Shaping | Per-destination connection and message-rate limits (Gmail, Microsoft, Yahoo and a default), backing off on `421`/`4.7.x` throttling replies | `shaping.ts` |
| Classification | SMTP replies → `delivered` / transient / permanent with a bounce class (`invalid-recipient`, `bad-domain`, `mailbox-full`, `spam-block`, `policy`, `auth`, `throttled`, `expired`, …) | `classify.ts` |
| Bounces and complaints | VERP replies on `bounces.<mailDomain>` (RFC 3464 DSN) and ARF complaint reports become events | `inbound.ts` |
| Events | Append-only table; the agent pulls by cursor and acknowledges | `events.ts` |
| Control socket | `PUT /state`, `POST /inject`, `GET /events`, `POST /events/ack`, `GET /health` on `/run/yoal/mail.sock` | `control.ts` |

**The agent drives it; yoal-mail holds no credentials.** It never talks to the control plane. The
agent pushes the mail state (§3.5) with the DKIM keys and credential hashes it fetched for this node,
injects outbox messages, and pulls events. DKIM keys stay in memory. After a restart, `yoal-mail`
answers `451 4.3.0` to submissions and holds deliveries until the agent pushes state again; the
agent checks `GET /health` every few seconds and pushes immediately.

**Spool.** `/var/lib/yoal/mail` (`YOAL_MAIL_DATA_DIR`) on the node's system disk. Queued mail
survives restarts of `yoal-mail` and of the agent, but not the loss of the node (§12).

**TLS.** Caddy already obtains certificates (DNS-01). The agent asks Caddy to manage
`mx.<mailDomain>` and `smtp.<mailDomain>`, copies the files to `/run/yoal/mail-tls/`, and
pushes a reload when they change. Outbound uses opportunistic STARTTLS. Required TLS for MTA-STS
domains comes in phase 3.

**Why our own.** KumoMTA was the first candidate. Its documented floor is 4 cores / 4 GB, it has no
Debian package, and its policy would have been Lua calling back into the agent for every decision.
Most of its machinery (egress pools, a throttle daemon shared across a fleet, millions of messages
an hour) serves a volume Yoal doesn't have. Spike E0 (SPIKES.md) showed the pieces Yoal needs
work under Bun 1.4: STARTTLS and implicit TLS on `smtp-server`, AUTH, DKIM sign and verify, and
200 messages over TLS in 149 ms at about 130 MB RSS with every library loaded.

### 3.3 Preflight and the Email → Mail server page

A platform admin enables Email from **Email → Mail server** by choosing the mail node. It's a setting
(no restart): the node's agent sees `mail` in its desired state and starts `yoal-mail`, and Yoal
publishes the platform records below through Cloudflare. **Not built yet:** the automated preflight
checks. Until they are, the operator runs them by hand. The checks, each re-runnable and shown as a list:

1. Port 25 egress: an `EHLO` to two large providers' MX hosts (no `MAIL FROM`).
2. Inbound reachability: the control plane connects to `<node ip>:25` from outside the node.
3. FCrDNS: `PTR(ip)` = `mx1.<mailDomain>` and `A(mx1.<mailDomain>)` = ip. Yoal creates the
   A record through Cloudflare; the PTR is a provider-console step, with the exact value to paste.
4. Blocklists: Spamhaus ZEN (queried with a DQS key when given; public resolvers get refused),
   Barracuda, SpamCop, and the IPv6 equivalents when v6 is on.
5. Budget: free memory against the MTA's `MemoryMax`.
6. Platform DNS that Yoal publishes: `mx.<mailDomain>` (A), `mx1.<mailDomain>` (A),
   `_spf.<mailDomain>` (TXT `v=spf1 ip4:<ips> -all`), `bounces.<mailDomain>` (MX →
   `mx.<mailDomain>`, plus SPF), `smtp.<mailDomain>` (A, for submission), and
   `<selector>._domainkey.<mailDomain>` (TXT, the platform sender's DKIM key, §4.3).

`<mailDomain>` is the **content domain** (`YOAL_CONTENT_DOMAIN`) unless a custom one is set: the
**Mail domain** field on this page (a domain or a URL; `PATCH /api/v1/email/settings`
`{ mailDomain }`, `null` resets), else `YOAL_MAIL_DOMAIN`. A content domain that is not a domain
name (`localhost`, an IP) falls back to the platform host's parent. The project slugs `mx1`, `smtp`
and `bounces` are reserved so no site shadows a mail host. Changing the mail domain moves every
host name: the PTR, the platform records and each org's SPF include and MX must follow.

The page is **Email → Mail server** (`/email/server`); the overview's setup checklist embeds its
node picker, live reverse DNS check and platform records for a first install. Direct delivery is
refused until 1, 3 and 4 pass. Inbound is refused until 2 passes. The page also
holds org sandbox/limits (§7.3), the smarthost relay (§3.4), the global pause switch, the spam filter switch (§6.2) and the
reputation summary (§7.2).

### 3.4 Smarthost relay (optional)

Per destination pattern (`*` or e.g. `outlook.com, hotmail.com`), `yoal-mail` can hand mail to a smarthost
(SES SMTP, any relay) instead of the MX. It covers a blocked port 25, a listed IP while delisting,
or a provider that keeps junking a new IP. Credentials are sealed platform secrets. Through SES, the
domain must also be verified in SES; Yoal can register it there with its own DKIM key (SES
"BYODKIM") when SES API keys are given (phase 3).

### 3.5 Desired state for mail nodes

`DesiredState.mail` (only for the node holding the role):

```ts
mail: {
  generation: number;                  // bumps on any change; yoal-mail ignores a push it already has
  hostnames: { helo: string; mx: string; submission: string; bounce: string };
  domains: Array<{ id; orgId; name; sending: boolean; receiving: boolean;
                   dkim: { selector; algorithm: 'rsa-sha256' | 'ed25519-sha256'; keyRef } [] }>;
  credentials: Array<{ id; orgId; projectId?; username; hash; allowedFromDomains: string[] }>;
  orgs: Array<{ orgId; state: 'sandbox' | 'active' | 'paused'; perSecond; perDay; verifiedRecipients?: string[] }>;
  suppressionVersion: number;          // the list itself is pulled incrementally (§7.1)
  routes: Array<InboundRoute>;         // §6
  relay?: Array<{ match: string[]; host; port; credentialRef }>;
}
```

Private keys and credentials are never in desired state as plaintext. `keyRef` and `credentialRef`
are fetched over the existing agent channel, opened by the control plane for that node (the D43
activation-env path), and held in agent memory only.

---

## 4. Sending identities

### 4.1 Domains (D116)

An **email domain** is an org resource (`email_domains`): a DNS name the org proves it controls and
then sends from, receives on, or both. Subdomains are separate identities (`mail.example.com`).
Unique across the platform; a second org claiming a verified domain gets 409.

- **DKIM key.** On create, the control plane generates an RSA-2048 key, sealed with the org key
  (`ctx.secrets`, D18). Selector `skf<yyyymm>`. An optional ed25519 key is dual-signed alongside
  (phase 3; not every receiver verifies ed25519).
- **Verification = DKIM.** The domain is verified when `<selector>._domainkey.<domain>` resolves to
  our public key, which proves control, as SES does. No separate TXT token.
- **Re-checks.** Daily. A record that stays missing for 72 h pauses sending for that domain and
  raises an alert. It resumes on the next good check.
- **Rotation.** `rotate_dkim` creates the next selector, publishes or shows its record, signs with
  both until the new one verifies, then retires the old key after 7 days.
- **Cloudflare.** When the domain sits in the platform's Cloudflare zone, or the org supplies a
  zone-scoped token, Yoal creates the records itself (grey, `comment: yoal-email`). Otherwise the
  dashboard and `get_email_domain` show them to copy. The setup guide's **Set up for me** button
  (`publishDomain`) writes them on demand when the zone is covered, for a domain added with
  automatic records off or before the token was saved; unlike the quiet publish in `checkDomain`,
  Cloudflare errors reach the user. The Cloudflare client widens from
  `CNAME | A` to `CNAME | A | TXT | MX` (`packages/core/src/domains.ts`).

### 4.2 Records per domain

| Record | Value | Required for | Created by Yoal |
|---|---|---|---|
| `skf<yyyymm>._domainkey.<domain>` TXT | `v=DKIM1; k=rsa; p=<key>` | Verification, sending | When the zone is reachable |
| `<domain>` TXT (SPF) | `v=spf1 include:_spf.<mailDomain> ~all`, merged into an existing SPF record, never a second one | Sending (SPF pass for custom MAIL FROM; recommended always) | Only when no SPF record exists; otherwise shown as an edit |
| `_dmarc.<domain>` TXT | `v=DMARC1; p=none; rua=mailto:dmarc@<domain>` suggested, or the ramp stage's record (§4.2.2) | Gmail/Yahoo bulk rules | Never overwritten, except a record Yoal created while the ramp runs; suggested if missing |
| `<domain>` MX | `10 mx.<mailDomain>` | Receiving | Only on explicit opt-in, refused while other MX records exist unless confirmed (§6.1) |
| `<mailfrom>.<domain>` MX + TXT | `mx.<mailDomain>` + SPF | Custom MAIL FROM (phase 3) | When the zone is reachable |

**Return path.** By default the envelope sender is a VERP address on the platform's bounce domain:
`b-<messageId>@bounces.<mailDomain>`. DMARC then aligns through DKIM (relaxed), which is
enough, and no per-domain MX is needed to collect bounces. Custom MAIL FROM (`bounce.<domain>`)
adds SPF alignment and comes in phase 3.

#### 4.2.1 Deliverability card (D417)

A domain's page shows five checks, each **pass**, **warn** or **fail** with the exact record that
fixes it (`GET /api/v1/email/domains/:name/deliverability`, `email:read`). The lookups run in
public DNS when the page loads, each bounded to 3 seconds, and the page streams them in.

| Check | Pass | Warn | Fail, and the fix shown |
|---|---|---|---|
| SPF | one record with `include:_spf.<mailDomain>` | it ends in `+all` (fix: `~all`) | none, two or more, or no include: the one merged record |
| DKIM | the key Yoal signs with is published | | missing or another key: the DKIM record |
| DMARC | `p=quarantine` (100%) or `p=reject` | `p=none`, a partial quarantine, or the ramp stage not published yet (fix: the stage record) | none, two or more, or no valid `p=`: the suggested record |
| PTR | the mail node's IPv4 resolves to `mx1.<mailDomain>` | no mail node IP yet | no PTR or another name: `<ip> PTR mx1.<mailDomain>`, set at the server host, not the domain's DNS |
| MX | any MX (sending only), or `mx.<mailDomain>` when receiving | no MX: some receivers distrust a domain that cannot receive | receiving without our MX: `10 mx.<mailDomain>` |

PTR is a platform setting, so it shows the same result on every domain; Email → Mail server
also checks it forward-confirmed.

#### 4.2.2 Staged DMARC ramp (D418)

Optional, per domain (`POST /api/v1/email/domains/:name/dmarc-ramp` `{ days? }`, `DELETE` to
stop; `email:update`). The ramp moves through **monitor (`p=none`) → quarantine 25% → 50% →
100%**, `days` per stage (default 7). Each daily check (§4.1) moves it on only when public DNS shows
the current stage's record exactly, DKIM passes and SPF passes, and the stage's time is up, so a
domain whose own mail would fail DMARC never reaches quarantine. When Yoal created the DMARC
record in Cloudflare it rewrites it at each stage; otherwise the card shows the record to publish
and the ramp waits for it. Each step is audited (`email.domain.dmarc-ramp.*`) and notifies people
with `email:update` in the org. Starting is refused when the domain already enforces at 100%.
Stopping leaves the published record as it is. The ramp ends at quarantine: `p=reject` is the
owner's call. Columns `dmarc_ramp_stage`, `dmarc_ramp_stage_at`, `dmarc_ramp_days` (migration
0157); the domain view carries `dmarcRamp`.

### 4.3 Single addresses

An **email address identity** (`email_addresses`), shown to users as a *sandbox recipient*, is
verified by a link sent to it. It does not let an org send *from* the address (that needs the
domain). It exists for the sandbox: an org in sandbox may only send to addresses at its own verified
domains or to verified addresses (§7.3). Verified addresses are also the only ones received mail can be
forwarded to (§6.3), in or out of the sandbox.

- **Adding** one (`email:update`) stores the lowercased address with the SHA-256 of a single-use
  32-byte token and mails `<platform origin>/verify-email-address?token=…` (D170). With a mail node
  set, the mail goes through **Yoal Email itself** from the platform sender
  `Yoal <no-reply@<mailDomain>>`, never from the org's domains (the org isn't trusted yet): it is
  queued in the org's outbox (tag `yoal: sandbox-verification`, `Auto-Submitted: auto-generated`),
  passes the org's sandbox, quota and sending-domain checks by design, still honours the suppression
  lists (`422 recipient_suppressed`), and shows in the org's activity, where a bounce suppresses the
  address for that org. While sending is paused platform-wide the add is refused (`409 email_paused`).
  Without a mail node it falls back to platform SMTP (D22, `YOAL_SMTP_*`); with neither the add is
  refused (`409 platform_mail_unavailable`). If the send fails nothing is stored. Adding an address
  that is already verified changes nothing.
- **The platform sender** signs with a platform DKIM key for `<mailDomain>` (setting
  `email.platform_dkim`, sealed with the platform key, created on first use). Its record
  `<selector>._domainkey.<mailDomain>` is one of the platform records (§3.3), and `yoal-mail` gets it
  as a sending domain with `orgId: '*'` that may sign mail injected for any org. SMTP submission can't
  use it: no org can add the mail domain, so it is never in an org's sending domains.
- **The link** lasts 24 hours. Adding a pending address again sends a fresh link and voids the old
  one, at most once a minute and 5 times per link lifetime (`sent_at`, `send_count`, migration 0066).
  An org holds at most 50 addresses, 10 of them pending (`EMAIL_SANDBOX_ADDRESS_LIMITS`).
- **The public page** shows the address and the org's name and asks for a click; only the POST
  confirms, so mail scanners that fetch links can't. Confirming sets `verified_at`, clears the token
  and bumps the pushed mail state so SMTP submissions see the address within seconds. Expired links
  answer `410 link_expired`, used or unknown ones `404 invalid_link`.
- **Removing** one makes sends to it refused again while the org is in sandbox; adding it back
  needs a new confirmation. Every step is audited (`email.address.add|resend|verify|remove`).

---

## 5. Sending

### 5.1 One message shape

```ts
EmailSendInput = {
  from: string | { name?: string; address: string };   // address on a verified sending domain
  to: Recipient[]; cc?: Recipient[]; bcc?: Recipient[];  // ≤ 50 recipients in total
  replyTo?: Recipient[];
  subject: string;
  text?: string; html?: string;                          // at least one
  attachments?: Array<{ filename; contentType; content: base64; contentId? }>;
  headers?: Record<string, string>;                      // allowlisted; no From/Sender/DKIM/Return-Path
  tags?: Record<string, string>;                         // ≤ 10, echoed in events and webhooks
  unsubscribe?: { url: string; oneClick?: boolean };     // List-Unsubscribe (+ RFC 8058 Post header)
  idempotencyKey?: string;                               // 24 h dedupe per org
  raw?: string;                                          // full MIME instead of the fields above
}
```

The control plane builds MIME with nodemailer's `MailComposer` (already a dependency) and sets
`Message-ID: <<messageId>@<sending domain>>`. The message id (`em_<26 base32>`) is returned
immediately and threads every event. Limits: 10 MB encoded, 50 recipients, 998-char lines; `raw`
must carry a `From:` on a verified domain.

### 5.2 Three ways in (D117)

| Path | Auth | Enters at | Notes |
|---|---|---|---|
| **REST** `POST /api/v1/email/send` | Yoal API key (or session) with `email:send`. Email credentials as Bearer are not accepted yet | Control plane `EmailService.send` → **outbox** | Batch form `POST /api/v1/email/send-batch` (≤ 100 messages) |
| **SMTP submission** `smtp.<mailDomain>:587/465` | AUTH PLAIN/LOGIN with an email credential | `yoal-mail` directly; authorised in-process against the pushed state | For any framework mailer |
| **Function `send_email` binding** | The binding itself (project + binding name) | Local agent's mail sink → control plane `/api/agent/email-send` → outbox | §5.5 |

**The outbox.** REST and binding sends land in `email_outbox` (SQLite, the body as a blob) in the
same transaction as the `email_messages` row. The mail node's agent long-polls
`/api/agent/email-outbox`, injects each message into `yoal-mail` (`POST /inject` on its control socket, message id
included), and acknowledges it once `yoal-mail` has spooled it. The row is then
deleted. This keeps the pull model (agents dial the control plane, never the reverse), lets the API
accept mail while the mail node restarts, and survives a mail node that isn't the control plane's
node. Outbox rows older than 24 h fail with `rejected: mail node unavailable`.

### 5.3 One policy function

`authorizeSend(snapshot, envelope) → { ok } | { reason }` lives in `packages/contracts` (pure, no
I/O) and runs in both places: in `EmailService.send` against the database, and in `yoal-mail` against
the pushed state for SMTP. It checks, in order: org state (paused → refuse; sandbox → recipients
allowed?), `From` domain verified and sending-enabled for the org (and in the credential's
`allowedFromDomains`), recipient count and size, rate and daily quota, then suppression. Suppressed
recipients are **dropped with a `suppressed` event**, not an error (SES behaviour), unless every
recipient is suppressed, which returns 422.

### 5.4 Credentials and project attachment

An **email credential** (`email_credentials`): username `skf_<id>`, a 40-byte secret shown once,
stored as a scrypt hash for authentication plus a sealed copy for injection. It is scoped to an org,
optionally to a project, and optionally to a list of from-domains.

`yoal email attach --project api [--prefix SMTP]` creates a project-scoped credential and injects at
activation (the brokers pattern, `consumerEnv`):

```
SMTP_HOST=smtp.<mailDomain>  SMTP_PORT=587  SMTP_SECURE=starttls
SMTP_USER=skf_…  SMTP_PASSWORD=…  SMTP_URL=smtp://skf_…:…@smtp.<mailDomain>:587
YOAL_EMAIL_API=https://<platformDomain>/api/v1/email   # the same credential works as Bearer
```

Apps on the mail node use the public name too: the certificate matches, and nothing depends on
where the app runs.

### 5.5 Functions: `send_email` binding

Wrangler's `send_email` config maps directly:

```jsonc
{ "send_email": [{ "name": "MAILER", "allowed_sender_addresses": ["hi@example.com"],
                   "allowed_destination_addresses": [] }] }
```

The binding accepts both Cloudflare shapes: `env.MAILER.send(new EmailMessage(from, to, raw))`
(`cloudflare:email`) and the structured `env.MAILER.send({ from, to, subject, html, text })`. The
binding worker (`packages/function-bindings/src/email.js`, ported from Miniflare's email worker
where it fits) POSTs to the local agent's mail sink over an `external` service, the
`analytics-sink.ts` pattern. The agent adds the project id and binding name and forwards to the
control plane, which checks that the binding exists in the project's active spec and applies the
binding's allowlists before `authorizeSend`. The binding is refused at deploy time when Email is not
enabled or the project's org has no verified sending domain.

---

## 6. Receiving (D118, D538, D539)

### 6.1 Turning it on

Receiving is per domain and opt-in: `PATCH /email/domains/:name { receiving: true }` on a verified
domain, with a mail node set. It adds the MX record (`10 mx.<mailDomain>`) through Cloudflare, or
shows it when the zone is elsewhere. If the domain already has MX records (Google Workspace,
Microsoft 365), Yoal answers `409 mx_exists` and suggests a subdomain (`in.example.com`) unless the
request says `replaceMx: true`, because taking the MX moves every mailbox on the domain. When DNS
can't be read, turning it on is refused (`503 dns_unavailable`) rather than guessed at. The mail node
hears of the domain before DNS points at it. Turning receiving off removes the MX record first.

A receiving domain that loses its DKIM record keeps receiving: only sending stops.

`yoal-mail` accepts mail on port 25 only for addresses that are set up on receiving domains, so the
mail node is never an open relay. Everything that is only wrong *for now* gets a 4xx, so the sender's
server keeps the message and tries again:

| Case | Answer at `RCPT` |
|---|---|
| Address not set up, and no catch-all | `550 5.1.1` |
| Address turned off | `550 5.2.1` |
| Domain receives, but has no addresses yet | `451` |
| The org's inbox is full, and the address keeps mail | `452` |
| Forward-only, and no target can take mail now (not confirmed, suppressed, org paused) | `450` |

### 6.2 Inbound checks

- SPF, DKIM and DMARC are evaluated once the message is in, and written as an
  `Authentication-Results` header. A DMARC failure under a `reject` policy is refused
  (`550 5.7.1`). Under `quarantine` the message is kept, marked *Suspicious*, and never forwarded,
  on a forward-only address too. If DNS fails while a policy would have been enforced, `451`. If the
  checks themselves fail or time out, the message is accepted with the results left as they are.
- 25 MB a message, 20 recipients a transaction, 300 messages a minute per IP, 20 refused recipients a
  session, and 2 GiB waiting on the node.

**The spam filter (D539)** is [rspamd](https://rspamd.com), the official image pinned by digest
(`apps/helper/src/mail-filter.ts`). `yoal-mail` asks it once per message, after the checks above, with
the connecting IP, the greeting, the envelope and the raw message (`POST /checkv2`):

| rspamd's score | What happens |
|---|---|
| Below 6 | Taken as usual, with the score |
| 6 and up | Kept and marked *Suspicious* with the reasons, never forwarded, on a forward-only address too |
| 15 and up | Refused (`550 5.7.1`) while the sender is connected, so nothing bounces to a forged address |
| No answer in 15 s, an error, not running | Taken without a score. A filter that is down must not lose mail |

- **When it runs.** On the mail node, while the setting is on (Email → Mail server, or `PATCH
  /email/settings { spamFilter }`; on by default) and some verified domain receives. The agent starts and
  stops it through the helper (`POST /v1/mail/filter/start|stop`, no input) and starts it again if it stays
  silent for 5 minutes. The first start pulls about 95 MB. It uses about 130 MB of memory, capped at 384 MB.
- **Isolation.** `yoal-mail-filter.service` is a container with its own user namespace and network, a
  read-only root, no capabilities, no volume and no secrets. `yoal-mail` reaches it over
  `/run/yoal/mail-filter/scan.sock`. It publishes no port: a loopback port would be open to every app on the
  node, and one could take it during a restart and be handed the mail.
- **What leaves the node.** Lookups of the sender's IP and of the domains and links in a message at public DNS
  blocklists, and downloads of rspamd's lists. rspamd's fuzzy check, which sends hashes of the content to
  rspamd.com, is off.
- **Blocklists have terms.** Spamhaus and some others refuse queries that come through a public resolver
  (1.1.1.1, 8.8.8.8), and are free only for low-volume, non-commercial use. A refused list counts for
  nothing, so the filter is weaker until the node resolves through a resolver of its own.
- **Not used:** Bayes learning, greylisting and rate limits, which need Redis. It is not a virus scanner.

### 6.3 Addresses

An **address** (`email_routes`) is one local part on a domain, or `*` for the catch-all. Mail matches
the exact address, then the address without its `+tag`, then the catch-all. An address that is turned
off still matches, so it can shut one name under a catch-all. A domain holds up to 200.

Each address does one or both of:

| Action | Delivery | Failure behaviour |
|---|---|---|
| `keep` | Accepted (`250`) into the node's spool, then pulled by the agent and stored by the control plane (§6.4) | Stays in the spool and is retried until the control plane has it |
| `forwardTo` (up to 5) | Accepted, then queued on `yoal-mail` like any other message | Retried and bounced like a send; the sender hears nothing |

**Who can be a target.** Only an address whose owner confirmed it (§4.3, the same list as sandbox
recipients), so Yoal can't be used to flood a stranger. Naming a new one mails it the link and
forwarding starts when it is confirmed. A target on the suppression list is skipped, and one that
gets suppressed raises a notice. An address in use as a target can't be removed from the list.

**What is sent.** The original message with its `From:` and DKIM signature untouched, ARC-sealed by
Yoal, from a VERP envelope sender on `bounces.<mailDomain>`. When only SPF vouched for a sender whose
domain enforces DMARC, forwarding would break it, so `From:` becomes the receiving address
(`"a at sender.test via example.com"`), `Reply-To` the sender, and Yoal signs it. Forwards are in the
message log as `forward`, with the subject `Forwarded from <address>` and never the sender's own.
They don't count towards the org's daily limit or its bounce and complaint rates.

**Planned (E2).** More actions on the same table: `function` (synchronous during `DATA`, so
`message.setReject(reason)` is a real `550`; a crash or a 30 s timeout is `451`; the `email()` handler
and `ForwardableEmailMessage` of Cloudflare Email Workers), `webhook` (JSON, signed as in §8.2,
retried for 24 h) and `bucket` (the raw `.eml`). Function and bucket targets must be on the mail node
until C2.

### 6.4 The inbox

Kept mail is in `email_inbound` (sender, recipient, subject, a snippet, check results, read or not)
with the original `.eml` sealed by the org's key in the platform's object store
(`email-inbound/<org>/<id>.eml`). It is deleted after **30 days**; an org holds up to **1 GiB**, and
new mail then waits with its sender (`452`) until there is room. Mail to a forward-only address leaves
a line in the inbox (who, when, where it went) and no content. Deleting an address keeps its mail;
deleting the domain or the org deletes it.

Everything in it needs **`email:inbox`**, the list too, because a subject line is often the sign-in
code itself. Owners and admins have it by role, and it can be granted on one domain. An agent gets it
only when a person ticks it (§9, D540).
Adding a forward needs it as well as `email:update`, since that is a way to read the mail. The first
opening of a message and each download of an original are audited.

**Picking up new mail.** `GET /email/inbox` returns `nextAfter`; passed back as `after` it lists what
was stored since, oldest first. It orders by when the control plane stored a message, not by
`receivedAt`, so mail the node handed over late is not skipped, and it holds back the current
millisecond so two messages stored in it cannot be split. Read marks play no part.

**Showing a stranger's HTML.** The dashboard puts it in a frame with no scripts and no origin, under
`default-src 'none'`: nothing is loaded from the network, so opening a message tells its sender
nothing. Links open in a new tab. Attachments and originals are only ever downloads. The CLI strips
control characters before printing.

### 6.5 Bounces and complaints arriving on port 25

`bounces.<mailDomain>` is handled before routing: DSNs for `b-<messageId>@…` become `bounced`
events (RFC 3464 DSN parsing in `yoal-mail`). ARF complaint reports (Yahoo CFL, Microsoft JMRP and other
feedback loops, which the operator must enrol in by hand; preflight links to them) become
`complained` events. Neither is ever routed to a tenant.

---

## 7. Suppression and reputation (D119)

### 7.1 Suppression list

`email_suppressions` is per org: `(org, address)` with a reason, `bounce` | `complaint` | `manual` |
`unsubscribe`, plus a source message id and a date.

- A hard bounce (class `invalid-recipient` or `bad-domain`, a permanent 5xx) adds the address
  immediately. Soft bounces add it after 3 consecutive failed messages over at least 72 h.
- A complaint adds the address immediately.
- RFC 8058 one-click unsubscribe POSTs to our `List-Unsubscribe` endpoint (when the send used
  `unsubscribe.oneClick` with Yoal hosting it) and add an `unsubscribe` suppression.
- Entries stay until removed (`manual` removal is audited). Bounce entries can carry an expiry.
- The agent holds the list as a versioned set (incremental pulls, sized for tens of thousands of
  rows), so SMTP authorisation stays local.

Platform-wide, an address that hard-bounces for two different orgs within 30 days also enters a
**platform suppression list** that every org honours. The shared IP pays for every org's mistakes,
so this matches SES's global list.

### 7.2 Rates and automatic pause

For each org, over a rolling window of the last 10,000 messages, or 14 days when fewer are sent,
and only once at least 200 messages have been sent:

| Metric | Warning (alert, banner) | Pause (sending refused until a platform admin resumes) |
|---|---|---|
| Hard-bounce rate | 4 % | 8 % |
| Complaint rate | 0.1 % | 0.3 % |

A paused org gets `403 email_paused` on every path, while already-queued mail drains. The built-in
alerts (D109's per-kind configuration) carry `email.bounce_rate`, `email.complaint_rate`,
`email.domain_unverified`, `email.blocklisted` and `email.queue_backlog`.

### 7.3 Sandbox and limits

Every org starts in **sandbox**: it may only send to its own verified domains and verified addresses,
200 messages a day, 1 a second. A platform admin moves an org to `active` with explicit limits
(default 10,000 a day, 10 a second). An org whose email a platform admin sets up (first domain or credential) starts `active`. The
limits are org quota fields alongside the existing quotas (plan 16).

**Production access requests** (`email_access_requests`, migration 0066) are how an org asks:

- An org **owner or admin** (`email:update` and the role) submits a use case (20–2,000 characters),
  the expected messages a day and optionally a website. Refused when the org is already `active`,
  while it is `paused` (a platform admin resumes it first), or while another request is pending (one
  pending request per org, a partial unique index). Every platform admin gets a notification that
  links to `/email/requests`.
- A **platform admin** (own dashboard session, `canAdministerPlatform`) approves or denies it.
  Approving moves the org to `active` with the limits given (the active defaults otherwise) in one
  transaction; denying needs a reason and leaves the org in sandbox, free to ask again. Moving an
  org out by hand in Email → Mail server answers its pending request as approved. The requester is
  emailed the outcome (and the reason or note) through platform SMTP.
- Requests are kept: the org sees its latest (`GET /email/access-request`), platform admins the
  queue, pending first (`GET /email/access-requests`). Audited as
  `email.access_request.create|approve|deny`.

---

## 8. Events, logs and webhooks (D120)

### 8.1 Events

`yoal-mail` writes each attempt as an `EmailEvent`, and the agent forwards them:
`accepted | delivered | deferred | bounced | complained | rejected | suppressed | received | dropped`
(phase 3 adds `opened | clicked | unsubscribed`), with message id, org, project, domain, recipient,
attempt number, remote MX and response, bounce class, TLS, tags, and timestamps.

- **ClickHouse** `email_events` (when telemetry is installed): rates, charts and the activity search
  over 90 days, with the standard rollups.
- **SQLite** `email_messages`: one row per message with its latest status per recipient, kept 30
  days (configurable), so the dashboard's message log and `get_email_message` work without
  ClickHouse. Bodies of sent mail are never kept after injection; received mail is
  kept as in §6.4.
- Rates for §7.2 come from counters in `email_messages`, not ClickHouse, so pausing works without
  telemetry.

### 8.2 Webhooks (event destinations)

`email_webhooks` per org: URL, event kinds, optional domain/tag filter and a signing secret. The
control plane delivers them with the **Standard Webhooks** headers (`webhook-id`,
`webhook-timestamp`, `webhook-signature` = HMAC-SHA256), retries with backoff for 24 h, and disables
a destination after 3 days of failure with an alert. Inbound `webhook` routes (§6.3) use the same
signer.

---

## 9. Surfaces

**Permissions** (`packages/contracts/src/permissions.ts`): `email:read` (domains, events,
suppressions), `email:send`, `email:update` (domains, routes, webhooks, suppressions),
`email:delete`, `email:inbox` (read and delete received mail, forward it; owners and admins, never
pre-ticked for an agent and not part of "Read only", D540) and `email:credentials` (create/reveal credentials; not granted to API keys by
default, never on MCP, D58). Platform-level controls (mail node, sandbox, pause, relay) are platform
admin only.

**REST** (`/api/v1/email/*`): `domains` (CRUD, `:name/check`, `:name/rotate-dkim`, `:name/deliverability`, `:name/dmarc-ramp`), `addresses`
(sandbox recipients: list, add or re-send, `DELETE :address`), `access-request` (the org's latest
request, `POST` to ask), `access-requests` (platform admin queue, `?status`, `POST :id` to decide),
`send`, `send-batch`, `messages` (list/search, `:id` with events), `suppressions`, `credentials`,
`routes` (receiving addresses), `inbox` (received mail: list, `:id`, `:id/raw`,
`:id/attachments/:index`), and `projects/:slug/email` for attach/detach. Documented in API.md when built.

**MCP:** `list_email_domains`, `get_email_domain` (records + check results, so an agent can tell the
user exactly what to paste), `create_email_domain`, `check_email_domain`, `send_email` (requires
human confirmation by elicitation and is refused while the org is in sandbox to non-verified
recipients), `list_email_messages`, `get_email_message`, `list_email_suppressions`,
`remove_email_suppression` (confirmed), `list_email_addresses`, `add_email_address` and
`remove_email_address` (both confirmed: adding mails a third party). Receiving (D540):
`set_email_receiving`, `list_email_routes`, `create_email_route`, `update_email_route`,
`delete_email_route`, and with `email:inbox` `list_received_emails`, `get_received_email`,
`get_received_email_attachment` and `mark_received_emails`. A sender's words are returned under
`untrusted`, apart from what Yoal checked, and suspected spam only on request. There is no tool that
deletes received mail, no credential tool, and none to request or decide production access; `get_email_status` points a sandboxed org at the request.

**CLI:** `yoal email domains add|list|check|rotate|rm`, `yoal email send --from … --to … --subject …
[--html file] [--text file]`, `yoal email log [--follow]`, `yoal email suppressions
list|add|rm`, `yoal email addresses list|add|rm`, `yoal email request-access --use-case …
--volume … [--website …]` (no flags: show the latest request), `yoal email credentials
create|list|revoke`, `yoal email attach|detach`, `yoal email domains update --receiving`, `yoal email routes
list|add|update|rm`, `yoal email inbox list|show|rm`. Planned: `yoal email webhooks …`.

**Dashboard: Email.** Every email surface lives in the Email area (D179); Platform keeps only an
entry that opens Mail server, and System → Notification channels keeps the platform SMTP relay (§10).
- **Overview** (`/email`): the setup checklist, then the org's sending state, quota, reputation,
  domains and recent activity. The checklist has seven steps from a fresh install to an app sending
  real mail, each judged from live state and each doing its work in place: choose the mail node
  (the node picker, for platform admins), point reverse DNS at it (checked live from the control
  plane: PTR names the HELO host and that host resolves back, preflight check 3; platform admins
  also see the platform records), add a domain (inline, without leaving the page), publish its
  records (the first unverified domain's records table with Set up for me and Check DNS now), send
  a test (done on the first `delivered`), connect an app (an SMTP credential exists or mail arrived
  other than from the dashboard), and leave the sandbox (the production access request opens in
  place). Platform-admin steps say so and tell other members whom to ask. Once every step is done
  the checklist folds into one line with *Show checklist*. Each embedded form posts to the same
  shared action its own page runs (`email/_lib/*.server.ts`), and the records tables, reverse DNS
  check, node picker and request dialog are the same components everywhere. `/email/setup` (the
  old setup guide) redirects here. Every other Email page shows a one-line "not set up" banner that
  points here until a mail node is chosen.
- The nav lists what both directions need first (Overview, Domains, Troubleshoot), then **Receiving**
  (Inbox, Addresses), **Sending** (Activity, Send a test, SMTP credentials, Suppressions, Sandbox)
  and, for platform admins, **System** (Access requests, Mail server).
- **Troubleshoot** (`/email/troubleshoot`): why mail doesn't arrive (§9.1). An address's menu and an
  empty inbox link to it.
- **Domains:** a records table with copy buttons and a live check per record, "Create in
  Cloudflare", DKIM rotation, and sending/receiving toggles.
- **Activity:** message log with search by recipient, message id or tag, and a per-message event
  timeline.
- **Sandbox** (`/email/sandbox`): the org's state; the production access request (form for owners
  and admins, the pending request, or the last denial's reason); and the sandbox recipients with
  add, resend and remove. The overview's Sending panel and the checklist's last step link to it.
- **Access requests** (`/email/requests`, platform admin, in the Platform group of the Email nav):
  pending requests with their use case and volume, approve (with limits) or deny (with a reason),
  and the decided history.
- **Mail server** (`/email/server`, platform admin, Platform group): §3.3, plus the live reverse DNS
  check and a *Platform mail* panel saying how sign-in links, invites and alerts (the mail node from
  the chosen sender, else the D22 relay, else the journal; §10), sandbox verification links (the
  mail node, D170) and org mail go out, with a link to the sender and relay settings. It was Settings → Email, which now redirects here.
- **Suppressions.**
- **Addresses** (`/email/addresses`): the receiving addresses and catch-alls, where each one's mail
  goes, targets that still have to confirm (with resend), and domains whose receiving is off.
- **Inbox** (`/email/inbox`): received mail with search, unread and paging; a message with its sender
  checks, text or HTML (§6.4), attachments and the original. It is marked read by the page once shown,
  not by loading it, because links are preloaded on hover.
- **Webhooks** (planned).
- **Sending:** credentials, attachments, the org's state, limits and bounce/complaint gauges.
- **Send a test:** compose one message (from a verified sending domain, to, subject, text or
  HTML) through `EmailService.send`, so limits, suppressions and the sandbox apply; it is tagged
  `source=dashboard-test` and opens the message's timeline in Activity. Domain pages link to it.

**Flag:** `YOAL_FEATURE_EMAIL`, default on. Until a mail node is configured, the overview leads
with the checklist and every other Email page shows a calm "not set up" banner pointing to it,
which is the telemetry pattern.

---

### 9.1 Troubleshoot (D542)

`/email/troubleshoot` answers "why doesn't mail arrive?" without a terminal. Anyone with `email:read`
can open it, and it sends and changes nothing. `EmailDiagnosisService`
(`packages/core/src/email-diagnosis.ts`) gathers the facts, and
`packages/contracts/src/email-diagnosis.ts` holds the wording and judging, which is pure.

- **One address.** For an address on one of the org's domains, the way in step by step: domain, MX,
  address or catch-all, where its mail goes, the mail server's own answer, last arrival. For any
  address, the way out: paused or sandboxed org, suppression, whether the recipient's domain takes
  mail, and the last message with its reply in plain words. Another org's domain is treated like any
  outside one.
- **Everything else.** The mail server (running, version, settings generation, certificate, spam
  filter, queue, port 25, greeting name, its A record and reverse DNS), the org (state, daily limit,
  reputation, mail stuck in the outbox, inbox space), every receiving address, and each domain's
  records looked up in public DNS. Then what failed in the last 7 days, grouped by cause.
- **States.** `pass`, `warn`, `fail`, `info` (a note, such as DMARC still monitoring) and `unknown`.
  A lookup that fails is `unknown`, never a missing record. Problems are listed first; what is fine
  folds away. **Copy report** gives the whole result as text.
- **The SMTP question.** The control plane connects to the mail node on port 25 and runs `EHLO`,
  `MAIL FROM:<>`, `RCPT TO` and `QUIT` (`smtp-probe.ts`), never `DATA`. It is what a sender really
  gets, so it finds a mail server that is out of step with the settings. Answers are kept for 10
  seconds (pages load on hover) and an org gets 20 connections a minute. A firewall that blocks only
  other networks is not seen from here, and the page says so.
- **What the mail server reports.** The mail node's heartbeat carries `yoal-mail`'s `/health`
  (`mailStatus`), which names its build. A build older than its agent means the process outlived an
  update. The report is held in memory; one older than a minute counts as none.
- **Who sees what.** Checks only a platform admin can fix reach other members without evidence,
  commands, records or links, and say whom to ask.

Updates restart `yoal-mail` and `yoal-identity` with the agent (`try-restart`, on update and
rollback), because both run the agent's binary.

---

## 10. Platform mail: Yoal Email first, the SMTP relay as fallback (D238)

Sign-in links, invitations, password resets, step-up codes, access-request decisions, pool mail and
email alerts all leave through one transport, `PlatformMailTransport` (`packages/core/src/notify.ts`,
built in `apps/control-plane/src/lib/server/platform-mail.ts` and the core's `config.email`).

- **Once Email has a mail node, platform mail goes through Yoal Email.** Each message is queued in
  the outbox with `Auto-Submitted: auto-generated` and a `yoal` tag naming its kind (`sign-in`,
  `password-reset`, `invite`, `alert`, `access-request`, `user-pool-<purpose>`, `platform-test`).
- **The sender is chosen in System → Notification channels** (Outbound email → *Send from*), stored in the
  setting `email.platform_sender` (platform admins only, audited as `email.platform_sender.update`):
  - *`no-reply@<mailDomain>` (the default, `auto`)*: the platform sender of §4.3, signed with the
    platform DKIM key and logged under the platform (`orgId '*'`, which has no sending state, so it
    is never auto-paused). Its bounces feed the platform suppression list.
  - *`no-reply@<domain>` for one of the admin's own org's verified sending domains*: signed with that
    domain's key and logged under that org, so it shows in that org's activity. Another tenant's
    domain can't be chosen. If the chosen domain stops verifying, has sending turned off, is removed
    or its org is paused, mail goes from `no-reply@<mailDomain>` and the page says why.
  - *SMTP relay only* (`relay`): Yoal Email is never used for platform mail.
- **The relay stays the fallback.** A message goes to the SMTP relay (`YOAL_SMTP_*`, D22), or to the
  journal without one, when the choice is `relay`, `EMAIL` is off, no mail node is set, sending is
  paused platform-wide, the mail node hasn't sent a heartbeat for a minute, or queueing fails (for
  example a suppressed recipient). Queueing is a local write, so a mail node that is online but
  can't deliver is not detected: its messages wait in the outbox like org mail. An install that
  must not depend on that pins *SMTP relay only*.
- **Sandbox verification mail is unchanged** (§4.3, D170): always the platform sender, logged under
  the org it verifies for.
- **Send test** on the Notification channels page sends the way real platform mail goes right now and says
  which path it took. Saving relay settings still sends a test through the relay itself.
- Email → Mail server's *Platform mail* panel shows the current path for each kind of mail (§9).

---

## 11. Phases

| Phase | Scope |
|---|---|
| **E0 spike** | Done 2026-11-07 (SPIKES.md): `smtp-server` STARTTLS/465/AUTH, `mailauth` DKIM sign + verify and `mailparser` under Bun 1.4; port 25 egress from the prod IP works. Still open: set the PTR, then a DKIM/SPF/DMARC pass at Gmail and Outlook. |
| **E1 outbound** | `mail` role + capability, helper install/remove, preflight, platform DNS, domains + DKIM + Cloudflare TXT/MX, outbox + REST send, SMTP submission, `authorizeSend`, credentials + attach, events → SQLite (+ ClickHouse), suppression from bounces/complaints, sandbox/limits/auto-pause, alerts, the dashboard pages, MCP, CLI. |
| **E2 inbound + functions** | Done (D538): port-25 inbound for receiving domains, SPF/DKIM/DMARC checks, addresses that keep or forward, the inbox. The spam filter (D539). Left: function/webhook/bucket actions, the `email()` handler, the `send_email` binding, tenant webhooks, address identities. |
| **E3 polish** | Custom MAIL FROM, ed25519 dual-signing, MTA-STS/TLS-RPT, DMARC aggregate report ingestion and a per-domain report view, smarthost relay with SES BYODKIM, rspamd learning from what people mark (needs Redis), templates (`{{var}}` stored per org), open/click tracking (opt-in, `<slug>--t.<contentDomain>`), a platform-hosted unsubscribe page. |
| **E4 HA** | Several mail nodes: weighted MX, outbox fan-out, spool on replicated volumes or drained on handover, SPF covering every node ([CLUSTERING.md](./CLUSTERING.md) C4/C5). |

---

## 12. Risks

| Risk | Mitigation |
|---|---|
| The prod IP has poor or no reputation; mail goes to spam even with a perfect setup | Sandbox + low default rates as an implicit warm-up; Gmail Postmaster Tools and Microsoft SNDS enrolment linked from preflight; the smarthost relay per destination as the escape hatch |
| One org burns the shared IP for everyone | Sandbox by default, auto-pause thresholds below the providers' lines, platform suppression list, global pause |
| Our MTA gets a delivery edge case wrong | Tests against a fake MX for every reply class; conservative retries and expiry; the smarthost relay as the escape hatch; per-attempt events make every failure visible |
| Losing the mail node loses queued mail | Outbox only deletes after `yoal-mail` has spooled the message; E4 for real HA. Documented as an L0 resource in CLUSTERING terms |
| Open relay or open submission by mistake | Port 25 accepts only receiving domains with routes; submission requires TLS + AUTH; tests enforce both, and preflight probes an open-relay attempt from outside |
| Backscatter (bouncing spam to forged senders) | Reject at SMTP time (`RCPT`/`DATA`) rather than accept-then-bounce, except for webhook/bucket retry exhaustion, which drops with an event and never sends a DSN to an unauthenticated sender |
| Function email handler latency holds SMTP sessions open | 30 s budget, per-route concurrency cap, `451` on overflow |
| Private keys leaking through desired state or logs | Keys sealed per org, opened for the mail node only, held in agent and `yoal-mail` memory, never in desired state, the spool or logs; passed over the 0660 unix socket |

---

## 13. Decisions (as recorded in DECISIONS.md)

These are summaries; the rows in [DECISIONS.md](./DECISIONS.md) are authoritative.

- **D114 (amends D22).** Tenant email is delivered by Yoal's own MTA directly to recipients' MX
  hosts. D22 keeps the platform's own mail (sign-in, invites, alerts) on an external SMTP relay so
  that it works when the mail node does not. *Why:* the user wants SES's job on their own nodes, and
  SES's tenant model (identities, suppression, events) can't be layered on a relay we don't
  control. *Rejected:* SES as the only transport (keeps the D22 constraint, but tenants on a shared
  AWS account); Postal (Ruby + MariaDB + RabbitMQ, too heavy).
- **D115.** The MTA is Yoal's own: `packages/mail`, run as `yoal-agent mail` under
  `yoal-mail.service` (the studio pattern), built on `smtp-server`, nodemailer's SMTP client,
  `mailauth` and `mailparser`. Yoal writes the spool, scheduler, delivery, shaping, classification
  and policy. The agent pushes state, injects outbox mail and pulls events over a unix socket;
  `yoal-mail` holds no credentials. *Why:* one language and one binary, in-process policy, no
  upstream pin, and a footprint that fits the edge. *Rejected:* KumoMTA (4-core floor, no Debian
  package, Lua calling back into the agent for every decision); Postfix (policy and events through
  log parsing); a per-org MTA (one IP, so one reputation anyway).
- **D116.** A domain is verified by its DKIM record alone. Yoal generates per-domain RSA keys sealed
  with the org key, and the default return path is VERP on `bounces.<mailDomain>`, with DMARC
  aligned through DKIM. Records are created through Cloudflare when the zone is reachable, never
  overwriting SPF or DMARC. *Rejected:* a separate TXT token (the DKIM record already proves
  control); requiring custom MAIL FROM in v1 (one more record per domain for little gain).
- **D117.** Three send paths share one pure `authorizeSend`. REST and binding sends go through a
  SQLite outbox that the mail node's agent pulls and injects; SMTP submission enters `yoal-mail`
  directly and is authorised there against the pushed state. *Rejected:* the control plane pushing to the MTA (breaks the pull model);
  everything through SMTP (the binding and REST would need credentials).
- **D542.** Email → Troubleshoot checks settings, DNS and the mail server's own SMTP answer, and says
  what to fix and who can (§9.1). *Rejected:* sending a real test message (needs an outside mailbox,
  and proves nothing about why); a commands-only runbook; showing members the server's internals.
- **D540.** Agents can read received mail and manage receiving addresses over MCP, once a person ticks
  `email:inbox`, and `/mcp` takes API keys for agents that cannot sign in. *Rejected:* keeping the
  inbox off MCP; deleting mail over MCP; letting a key confirm IAM changes.
- **D538 (amends D118).** Received mail can be kept to read in Yoal for 30 days, forwarded to confirmed
  addresses, or both. `email:inbox` guards it. *Rejected:* IMAP mailboxes;
  forwarding to any address; storing mail in a tenant bucket.
- **D539.** Received mail is scored by rspamd, run beside `yoal-mail` while a domain receives. 6 marks a
  message, 15 refuses it, and no answer lets it through. *Rejected:* our own filter; SpamAssassin;
  rspamd on a loopback port; its fuzzy check, which sends hashes of the mail to a third party.
- **D118.** Inbound is opt-in per domain and refused over existing MX records unless confirmed. Mail
  is accepted only for routed recipients. Function routes run synchronously during `DATA`, so
  `setReject` is a real SMTP rejection; webhook and bucket routes are accept-then-deliver. Function
  and bucket targets must be on the mail node until C2. *Rejected:* store-and-forward for functions
  (no real reject; backscatter).
- **D119.** Every org has a suppression list fed by hard bounces, complaints and unsubscribes, plus a
  platform list for cross-org hard bounces. Orgs start in sandbox (orgs set up by a platform admin excepted)
  and pause automatically at an 8 % bounce rate or 0.3 % complaint rate. *Rejected:* trusting every
  org on a shared IP.
- **D238 (amends D22, D114).** Platform mail goes through Yoal Email once a mail node is set, from
  `no-reply@` the platform mail domain or one of the admin's own org's verified sending domains
  (chosen in System → Notification channels), and falls back to the SMTP relay whenever the mail node
  can't take it. *Why:* the user wants the platform's own mail sent by the platform's own MTA when
  it is set up. *Rejected:* keeping platform mail on the relay only (D22 as written); sending from
  any tenant's domain.
- **D120.** Email events live in SQLite (30-day message log and the rate counters, so the product
  works without ClickHouse) and in ClickHouse when installed. Tenant webhooks use Standard Webhooks
  signing. *Rejected:* ClickHouse as a hard dependency.

## 14. Open questions

1. Resolved by D115: `yoal-agent mail` as a native unit.
2. Templates: store them per org in v1 (SES parity), or leave rendering to the app? (Proposed: E3.)
3. Whether to accept `raw` MIME on REST at all in v1, or only through SMTP and the binding.
4. Dedicated IPs per org once more than one IP exists.
