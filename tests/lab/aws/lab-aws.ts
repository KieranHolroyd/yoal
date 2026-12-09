#!/usr/bin/env bun
/**
 * The HA lab, AWS form (tests/lab/README.md "The AWS form"): the same four nodes as the container
 * and VM forms (`../lab.config.ts`: names, addresses, roles, zones, installer flags, the bootstrap,
 * the TLS-front join and the fault-injection helper), on EC2 instances you pay for by the hour and
 * throw away. Each node has its own kernel, clock, disk and NIC; losing one is a real power cut.
 *
 *   bun tests/lab/aws/lab-aws.ts up [--only lab-a,…] [--ttl 3h] [--feature NAME=1 …] [--upgrade]
 *                                   [--instance-type m7i-flex.large] [--region eu-west-2]
 *                                   [--admin-cidr 203.0.113.7/32] [--no-faults]
 *   bun tests/lab/aws/lab-aws.ts status [--json]
 *   bun tests/lab/aws/lab-aws.ts extend <duration>        move the expiry to now + duration
 *   bun tests/lab/aws/lab-aws.ts run <scenario> [flags…]  a tests/ha/scenarios script against this lab
 *   bun tests/lab/aws/lab-aws.ts fault <node|all> <verb|list|revert <id>|clear-all> [--flags]
 *   bun tests/lab/aws/lab-aws.ts kill|stop|start <node>  EC2 force stop, orderly stop, start
 *   bun tests/lab/aws/lab-aws.ts exec <node> -- <argv…>
 *   bun tests/lab/aws/lab-aws.ts ssh <node>
 *   bun tests/lab/aws/lab-aws.ts logs <node> [unit]
 *   bun tests/lab/aws/lab-aws.ts api <METHOD> <path> [json]
 *   bun tests/lab/aws/lab-aws.ts down                     destroy everything, then check nothing is left
 *   bun tests/lab/aws/lab-aws.ts stragglers               every yoal-lab instance in the region, any checkout
 *
 * Every lab expires (`--ttl`, default 3h, at most 24h): each running node powers itself off at the
 * expiry, which terminates it, with this machine off or the checkout gone. It needs no IAM, so the
 * lab's AWS user need not create roles. `extend` moves it.
 *
 * AWS credentials come from the usual places (profile, SSO, environment); the driver never reads
 * them. Only the operator's address (`--admin-cidr`, else this machine's public IPv4 as a /32) may
 * reach the nodes' SSH and lab-a's edge.
 */
import './form.ts';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONTROL, LAB, WORKERS, labNode, type LabNode } from '../lab.config.ts';
import { checkoutTar, run, stream } from '../lib/docker.ts';
import { Observer, PLATFORM_HOST, api, fleetNodes, helperCall, platformFeatures, type FleetNode } from '../lib/api.ts';
import { faultBody, flagValue } from '../lib/fault-body.ts';
import { featureEnvFiles, featureMismatches, formatFeatures, mergeFeatures, parseFeatureArgs, renderFeatureEnv, type LabFeatures } from '../lib/features.ts';
import { nodeExec, nodePower, publicBase } from '../lib/nodes.ts';
import {
	AWS_OUT_DIR,
	AWS_STATE_DIR,
	KNOWN_HOSTS,
	parseDuration,
	SSH_KEY,
	SSH_USER,
	awsCli,
	awsNode,
	closeSsh,
	expiryFrom,
	formatRemaining,
	hasSshKey,
	readAwsState,
	requireAwsState,
	sshArgv,
	sshOptions,
	waitForSsh,
	writeAwsState,
	type AwsLabState,
} from './aws.ts';

const HERE = import.meta.dir;
const REPO = resolve(HERE, '../../..');
const TF_DIR = join(HERE, 'terraform');
const TF_DATA_DIR = join(AWS_STATE_DIR, 'terraform');
const TF_STATE = join(AWS_STATE_DIR, 'terraform.tfstate');
const TF_VARS = join(AWS_STATE_DIR, 'lab.tfvars.json');
const BUN = '/opt/yoal/runtime/bin/bun';
/** Lab-only port on lab-a that hands a file to the other nodes over the VPC (the fault helper). */
const SHARE_PORT = 47998;
const DEFAULTS = { region: 'eu-west-2', instanceType: 'm7i-flex.large', ttl: '3h' } as const;

const say = (message: string) => console.log(`\x1b[1m==> ${message}\x1b[0m`);
const note = (message: string) => console.log(`    ${message}`);

// --- Terraform ---------------------------------------------------------------------------------

const TF_ENV = { TF_DATA_DIR, TF_IN_AUTOMATION: '1', TF_INPUT: '0' };

function terraform(args: string[], options: { allowFailure?: boolean } = {}) {
	return run(['terraform', `-chdir=${TF_DIR}`, ...args], { env: TF_ENV, allowFailure: options.allowFailure });
}

async function terraformStream(args: string[], label: string): Promise<void> {
	mkdirSync(AWS_OUT_DIR, { recursive: true });
	const log = join(AWS_OUT_DIR, `terraform-${label}.log`);
	note(`terraform ${args[0]} (log: ${log})`);
	const child = Bun.spawn(['terraform', `-chdir=${TF_DIR}`, ...args], { env: { ...process.env, ...TF_ENV }, stdout: 'pipe', stderr: 'pipe' });
	const file = Bun.file(log).writer();
	const tail: string[] = [];
	const pump = async (readable: ReadableStream<Uint8Array>) => {
		const decoder = new TextDecoder();
		let carry = '';
		for await (const chunk of readable) {
			file.write(chunk);
			carry += decoder.decode(chunk, { stream: true });
			const lines = carry.split('\n');
			carry = lines.pop() ?? '';
			for (const line of lines) {
				const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
				tail.push(plain);
				if (tail.length > 40) tail.shift();
				if (/Creation complete|Destruction complete|Modifications complete|Apply complete|Destroy complete|Error:/.test(plain)) console.log(`  tf │ ${plain.trim().slice(0, 160)}`);
			}
		}
	};
	await Promise.all([pump(child.stdout), pump(child.stderr)]);
	const code = await child.exited;
	await file.end();
	if (code !== 0) throw new Error(`terraform ${args[0]} exited ${code}:\n${tail.join('\n').trim().slice(-2500)}\n(full log: ${log})`);
}

function terraformInit(): void {
	mkdirSync(TF_DATA_DIR, { recursive: true });
	terraform(['init', '-input=false', '-no-color', `-backend-config=path=${TF_STATE}`]);
}

function writeTfvars(state: AwsLabState): void {
	const vars = {
		lab_id: state.labId,
		region: state.region,
		availability_zone: state.availabilityZone ?? '',
		subnet_cidr: LAB.network.subnet,
		nodes: Object.fromEntries(Object.keys(state.nodes).map((name) => [name, labNode(name).ip])),
		instance_type: state.instanceType,
		ssh_public_key: Bun.spawnSync(['cat', `${SSH_KEY}.pub`]).stdout.toString().trim(),
		admin_cidr: state.adminCidr,
		expires_at: state.expiresAt,
		bun_version: LAB.image.bunVersion,
	};
	writeFileSync(TF_VARS, `${JSON.stringify(vars, null, 2)}\n`, { mode: 0o600 });
}

/** Apply the state's node set and expiry; record what AWS gave each node. */
async function apply(state: AwsLabState, label: string): Promise<void> {
	writeTfvars(state);
	writeAwsState(state);
	terraformInit();
	await terraformStream(['apply', '-auto-approve', '-input=false', '-no-color', `-var-file=${TF_VARS}`], label);
	const nodes = JSON.parse(terraform(['output', '-json', 'nodes']).stdout) as Record<string, { instance_id: string; public_ip: string; private_ip: string }>;
	// Public addresses from EC2 itself: Terraform's view can be one refresh behind (a stop and start).
	const ids = Object.values(nodes).map((node) => node.instance_id);
	const live = new Map(JSON.parse(awsCli(state.region, ['ec2', 'describe-instances', '--instance-ids', ...ids, '--query', 'Reservations[].Instances[].[InstanceId,PublicIpAddress]']).stdout) as Array<[string, string | null]>);
	state.nodes = Object.fromEntries(
		Object.entries(nodes).map(([name, node]) => {
			const publicIp = live.get(node.instance_id);
			if (!publicIp) throw new Error(`${name} (${node.instance_id}) has no public IPv4; \`down\` and \`up\` again`);
			return [name, { instanceId: node.instance_id, publicIp, privateIp: node.private_ip }];
		}),
	);
	state.availabilityZone = JSON.parse(terraform(['output', '-json', 'availability_zone']).stdout) as string;
	writeAwsState(state);
}

// --- up ----------------------------------------------------------------------------------------

async function operatorCidr(args: string[]): Promise<string> {
	const given = flagValue(args, '--admin-cidr');
	if (given) return given;
	const response = await fetch('https://checkip.amazonaws.com', { signal: AbortSignal.timeout(10_000) });
	const ip = (await response.text()).trim();
	if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error(`could not tell this machine's public IPv4 (got "${ip.slice(0, 60)}"); pass --admin-cidr`);
	return `${ip}/32`;
}

function ensureKey(): void {
	if (hasSshKey()) return;
	mkdirSync(AWS_STATE_DIR, { recursive: true, mode: 0o700 });
	run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'yoal-ha-lab', '-f', SSH_KEY]);
}

function selected(args: string[]): LabNode[] {
	const only = flagValue(args, '--only');
	if (!only) return [...LAB.nodes];
	const names = only.split(',').map((name) => labNode(name.trim()).name);
	if (!names.includes(CONTROL.name)) throw new Error(`--only must include the control node ${CONTROL.name}`);
	return LAB.nodes.filter((node) => names.includes(node.name));
}

/** Wait for SSH, then for cloud-init (packages, Bun) to finish. */
async function waitForNode(name: string): Promise<void> {
	await waitForSsh(name);
	const done = nodeExec(name, ['cloud-init', 'status', '--wait'], { allowFailure: true });
	// 2: finished with a recoverable error (a deprecated key, say); the Bun check below is what counts.
	if (done.code !== 0 && done.code !== 2) throw new Error(`${name}: cloud-init failed (${done.code}): ${(done.stdout + done.stderr).trim().slice(-500)}`);
	if (nodeExec(name, ['test', '-x', BUN], { allowFailure: true }).code !== 0)
		throw new Error(`${name}: cloud-init finished without ${BUN}; see \`lab-aws.ts exec ${name} -- cat /var/log/cloud-init-output.log\``);
	// The cost guard: without it a forgotten lab runs until someone notices.
	if (nodeExec(name, ['systemctl', 'is-active', '--quiet', 'yoal-lab-ttl.timer'], { allowFailure: true }).code !== 0)
		throw new Error(`${name}: the expiry timer (yoal-lab-ttl.timer) is not active; \`down\` this lab`);
}

function setGuestDeadline(names: string[], expiresAt: string): void {
	for (const name of names) nodeExec(name, ['tee', '/etc/yoal-lab-ttl/expires-at'], { stdin: `${expiresAt}\n` });
}

function installed(node: LabNode): boolean {
	return nodeExec(node.name, ['test', '-f', node.role === 'control' ? '/etc/yoal/yoal.env' : '/etc/yoal/agent.env'], { allowFailure: true }).code === 0;
}

/** The checkout, gzipped once, to every node in parallel. */
async function shipCheckout(nodes: LabNode[]): Promise<void> {
	const tar = Bun.gzipSync(checkoutTar(REPO) as Uint8Array<ArrayBuffer>);
	note(`shipping the checkout (${(tar.length / 1e6).toFixed(1)} MB gzipped) to ${nodes.map((node) => node.name).join(', ')}`);
	await Promise.all(
		nodes.map(async (node) => {
			const child = Bun.spawn(sshArgv(node.name, ['sh', '-c', 'rm -rf "$0" && mkdir -p "$0" && tar -xz --no-same-owner -C "$0"', LAB.sourceDir]), { stdin: tar, stdout: 'ignore', stderr: 'pipe' });
			const code = await child.exited;
			if (code !== 0) throw new Error(`${node.name}: shipping the checkout failed (${code}): ${(await new Response(child.stderr).text()).trim().slice(-400)}`);
		}),
	);
}

async function installer(node: LabNode, extra: string[], env: Record<string, string>): Promise<void> {
	const log = join(AWS_OUT_DIR, `install-${node.name}.log`);
	note(`${node.name}: installer ${extra.filter((arg) => !arg.startsWith('https://')).join(' ')} (log: ${log})`);
	const argv = sshArgv(node.name, [BUN, 'scripts/install/main.ts', ...LAB.installFlags, ...extra], { env: { YOAL_SOURCE_DIR: LAB.sourceDir, ...env }, workdir: LAB.sourceDir });
	const code = await stream(argv, log, node.name);
	if (code !== 0) throw new Error(`${node.name}: the installer exited ${code}; see ${log}`);
}

function bootstrap(args: string[]): { origin: string; joinTokens: Record<string, string>; nodes: FleetNode[] } {
	const result = nodeExec(CONTROL.name, [BUN, `${LAB.sourceDir}/tests/lab/node/bootstrap.ts`, ...args]);
	for (const line of result.stderr.trim().split('\n').filter(Boolean)) note(line);
	return JSON.parse(result.stdout);
}

/**
 * Build the fault-injection helper once on lab-a and install it on every node. The binary goes
 * node to node over the VPC (a one-file server on lab-a, checked by its sha256), not through the
 * operator's uplink.
 */
function installFaultHelper(nodes: LabNode[]): void {
	say('installing the fault-injection test build of the helper (apps/helper/src/main-faults.ts)');
	const helperDir = '/opt/yoal/current/repo/apps/helper';
	const binary = `${helperDir}/dist/yoal-helper-faults`;
	nodeExec(CONTROL.name, [BUN, 'run', '--cwd', helperDir, 'build:faults']);
	const sha = nodeExec(CONTROL.name, ['sha256sum', binary]).stdout.split(/\s+/)[0]!;
	const dropIn = ['# HA lab only (tests/lab): the fault-injection test build of the helper.', '[Service]', 'ExecStart=', 'ExecStart=/opt/yoal-lab/bin/yoal-helper-faults', ''].join('\n');
	const remote = nodes.filter((node) => node.name !== CONTROL.name);
	if (remote.length) {
		const serve = `Bun.serve({ hostname: ${JSON.stringify(CONTROL.ip)}, port: ${SHARE_PORT}, fetch: () => new Response(Bun.file(${JSON.stringify(binary)})) })`;
		nodeExec(CONTROL.name, ['systemctl', 'stop', 'yoal-lab-share.service'], { allowFailure: true });
		nodeExec(CONTROL.name, ['systemd-run', '--unit', 'yoal-lab-share', '--collect', '--property', 'RuntimeMaxSec=600', BUN, '-e', serve]);
	}
	try {
		for (const node of nodes) {
			nodeExec(node.name, ['mkdir', '-p', '/opt/yoal-lab/bin', '/etc/systemd/system/yoal-helper.service.d']);
			if (node.name === CONTROL.name) nodeExec(node.name, ['install', '-m', '0755', binary, '/opt/yoal-lab/bin/yoal-helper-faults']);
			else {
				const fetchIt = `for i in 1 2 3 4 5; do curl -fsS -o /opt/yoal-lab/bin/yoal-helper-faults.new "http://$0:$1/" && break; sleep 1; done; echo "$2  /opt/yoal-lab/bin/yoal-helper-faults.new" | sha256sum -c --quiet && chmod 0755 /opt/yoal-lab/bin/yoal-helper-faults.new && mv /opt/yoal-lab/bin/yoal-helper-faults.new /opt/yoal-lab/bin/yoal-helper-faults`;
				nodeExec(node.name, ['sh', '-c', fetchIt, CONTROL.ip, String(SHARE_PORT), sha]);
			}
			nodeExec(node.name, ['tee', '/etc/systemd/system/yoal-helper.service.d/90-yoal-lab-faults.conf'], { stdin: dropIn });
			nodeExec(node.name, ['systemctl', 'daemon-reload']);
			nodeExec(node.name, ['systemctl', 'restart', 'yoal-helper.service']);
		}
	} finally {
		if (remote.length) nodeExec(CONTROL.name, ['systemctl', 'stop', 'yoal-lab-share.service'], { allowFailure: true });
	}
}

/** As the container form: render the flags into each node's env files, restart, check the platform agrees. */
async function applyFeatures(nodes: LabNode[], features: LabFeatures): Promise<void> {
	if (!Object.keys(features).length) return;
	say(`feature flags: ${formatFeatures(features)}`);
	for (const node of nodes) {
		for (const { file, unit } of featureEnvFiles(node.role)) {
			const current = nodeExec(node.name, ['cat', file], { allowFailure: true });
			if (current.code !== 0) continue;
			const rendered = renderFeatureEnv(current.stdout, features);
			if (!rendered.changed) continue;
			nodeExec(node.name, ['tee', file], { stdin: rendered.text });
			nodeExec(node.name, ['systemctl', 'restart', unit]);
			note(`${node.name}: ${file} updated, ${unit} restarted`);
		}
	}
	const deadline = Date.now() + 180_000;
	let wrong = featureMismatches(features, await platformFeatures());
	while (wrong.length && Date.now() < deadline) {
		await Bun.sleep(2000);
		wrong = featureMismatches(features, await platformFeatures());
	}
	if (wrong.length) throw new Error(`the control plane does not report ${wrong.join(', ')} as asked (GET /api/setup/status → features)`);
	note(`the control plane reports ${formatFeatures(features)}`);
}

async function waitForFleet(expected: string[], timeoutMs = 240_000): Promise<FleetNode[]> {
	const deadline = Date.now() + timeoutMs;
	let nodes: FleetNode[] = [];
	while (Date.now() < deadline) {
		nodes = fleetNodes();
		const online = expected.every((name) => nodes.find((node) => node.name === name)?.status === 'online');
		const handshakes = expected
			.filter((name) => name !== CONTROL.name)
			.every((name) => Number(nodeExec(name, ['sh', '-c', "wg show all latest-handshakes | awk '{print $3}' | sort -n | tail -1"], { allowFailure: true }).stdout.trim() || 0) > 0);
		if (online && handshakes) return nodes;
		await Bun.sleep(3000);
	}
	throw new Error(`fleet not ready: ${nodes.map((node) => `${node.name}=${node.status}`).join(', ')}`);
}

async function up(args: string[]): Promise<void> {
	const started = Date.now();
	const phases: Record<string, number> = {};
	let mark = Date.now();
	const phase = (name: string) => {
		phases[name] = Math.round((Date.now() - mark) / 1000);
		mark = Date.now();
	};
	mkdirSync(AWS_OUT_DIR, { recursive: true });
	const existing = readAwsState();
	const region = flagValue(args, '--region') ?? existing?.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? DEFAULTS.region;
	const instanceType = flagValue(args, '--instance-type') ?? existing?.instanceType ?? DEFAULTS.instanceType;
	if (existing && existing.region !== region) throw new Error(`this lab is in ${existing.region}; \`down\` it before moving to ${region}`);
	if (existing && Object.keys(existing.nodes).length && existing.instanceType !== instanceType)
		throw new Error(`this lab runs ${existing.instanceType}; \`down\` it before changing to ${instanceType}`);
	const nodes = selected(args);
	// A later `up --only lab-a` must not destroy nodes an earlier `up` created.
	const names = new Set([...Object.keys(existing?.nodes ?? {}), ...nodes.map((node) => node.name)]);
	const all = LAB.nodes.filter((node) => names.has(node.name));
	ensureKey();
	const state: AwsLabState = {
		labId: existing?.labId ?? randomBytes(3).toString('hex'),
		region,
		instanceType,
		adminCidr: await operatorCidr(args),
		createdAt: existing?.createdAt ?? new Date().toISOString(),
		expiresAt: expiryFrom(Date.now(), parseDuration(flagValue(args, '--ttl') ?? DEFAULTS.ttl)),
		...(existing?.availabilityZone ? { availabilityZone: existing.availabilityZone } : {}),
		nodes: Object.fromEntries(all.map((node) => [node.name, existing?.nodes[node.name] ?? { instanceId: '', publicIp: '', privateIp: node.ip }])),
		features: mergeFeatures(existing?.features, parseFeatureArgs(args)),
	};
	say(`AWS lab ${state.labId}: ${all.map((node) => node.name).join(', ')} on ${instanceType} in ${region}, expires ${state.expiresAt} (${formatRemaining(state.expiresAt)}); SSH and edge open to ${state.adminCidr}`);
	await apply(state, 'up');
	note(`zone ${state.availabilityZone}; ${Object.entries(state.nodes).map(([name, node]) => `${name} ${node.publicIp}`).join(', ')}`);
	phase('terraform');

	say('waiting for SSH and cloud-init');
	await Promise.all(all.map((node) => waitForNode(node.name)));
	setGuestDeadline(all.map((node) => node.name), state.expiresAt);
	phase('boot');

	await shipCheckout(all);
	phase('ship');

	if (!installed(CONTROL)) await installer(CONTROL, [...LAB.controlInstallFlags, '--public-address', CONTROL.ip], {});
	else if (args.includes('--upgrade')) await installer(CONTROL, [...LAB.controlInstallFlags, '--upgrade'], {});
	else note(`${CONTROL.name}: already installed (pass --upgrade to rebuild from the checkout)`);
	phase('control');

	const pending = WORKERS.filter((node) => names.has(node.name) && !installed(node));
	const single = all.length === 1;
	say(`${CONTROL.name}: bootstrap (owner, API key${single ? ', no cluster settings: single node' : `, failover ${LAB.cluster.failover ? 'on' : 'off'}`}${pending.length ? `, join tokens for ${pending.map((n) => n.name).join(', ')}` : ''})`);
	const boot = bootstrap([
		...(single ? [] : ['--failover', LAB.cluster.failover ? 'on' : 'off', '--edge-endpoint', CONTROL.ip]),
		'--nodes', `${CONTROL.name}=${CONTROL.zone}`,
		...(pending.length ? ['--join', pending.map((node) => node.name).join(','), '--remove', pending.map((node) => node.name).join(',')] : []),
	]);
	if (pending.length) {
		say(`joining ${pending.map((node) => node.name).join(', ')} through a lab TLS front on ${CONTROL.name}:${LAB.joinTlsPort}`);
		nodeExec(CONTROL.name, [BUN, `${LAB.sourceDir}/tests/lab/node/tls-front.ts`, '--address', CONTROL.ip, '--certs-only']);
		nodeExec(CONTROL.name, ['systemctl', 'stop', 'yoal-lab-tls-front.service'], { allowFailure: true });
		nodeExec(CONTROL.name, ['systemd-run', '--unit', 'yoal-lab-tls-front', '--collect', BUN, `${LAB.sourceDir}/tests/lab/node/tls-front.ts`, '--address', CONTROL.ip, '--port', String(LAB.joinTlsPort)]);
		const ca = nodeExec(CONTROL.name, ['cat', '/etc/yoal-lab/tls/ca.crt']).stdout;
		for (const node of pending) {
			nodeExec(node.name, ['mkdir', '-p', '/etc/yoal-lab']);
			nodeExec(node.name, ['tee', '/etc/yoal-lab/ca.crt'], { stdin: ca });
		}
		try {
			await Promise.all(
				pending.map((node) =>
					installer(node, ['--join', `https://${CONTROL.ip}:${LAB.joinTlsPort}`, '--name', node.name, '--endpoint', node.ip], {
						NODE_EXTRA_CA_CERTS: '/etc/yoal-lab/ca.crt',
						YOAL_JOIN_TOKEN: boot.joinTokens[node.name]!,
					}),
				),
			);
		} finally {
			nodeExec(CONTROL.name, ['systemctl', 'stop', 'yoal-lab-tls-front.service'], { allowFailure: true });
		}
	}
	phase('workers');

	await applyFeatures(all, state.features ?? {});
	phase('features');

	if (!args.includes('--no-faults')) installFaultHelper(all);
	phase('faultHelper');

	say('waiting for every node to heartbeat and every overlay tunnel to handshake');
	await waitForFleet(all.map((node) => node.name));
	bootstrap(['--nodes-only', '--nodes', all.map((node) => `${node.name}=${node.zone}`).join(','), '--slice-mb', String(LAB.cluster.sliceMb)]);
	phase('fleet');

	const total = Math.round((Date.now() - started) / 1000);
	writeFileSync(join(AWS_OUT_DIR, 'up-timings.json'), `${JSON.stringify({ at: new Date().toISOString(), nodes: all.map((node) => node.name), instanceType, region, totalS: total, phasesS: phases }, null, 2)}\n`);
	await status(false);
	say(`AWS lab up in ${total} s (${Object.entries(phases).map(([name, secs]) => `${name} ${secs}`).join(', ')})`);
	note(`run a scenario: bun tests/lab/aws/lab-aws.ts run kill-node --node lab-b`);
	note(`expires ${state.expiresAt} (${formatRemaining(state.expiresAt)}); \`extend 2h\` for longer, \`down\` when done`);
}

// --- extend, status, stragglers ----------------------------------------------------------------

async function extend(args: string[]): Promise<void> {
	const state = requireAwsState();
	state.expiresAt = expiryFrom(Date.now(), parseDuration(args[0] ?? DEFAULTS.ttl));
	say(`moving the expiry to ${state.expiresAt} (${formatRemaining(state.expiresAt)})`);
	await apply(state, 'extend');
	const states = instanceStates(state);
	const running = Object.keys(state.nodes).filter((name) => states[name] === 'running');
	setGuestDeadline(running, state.expiresAt);
	note(`deadline rewritten on ${running.join(', ') || 'no running node'}`);
}

function instanceStates(state: AwsLabState): Record<string, string> {
	const ids = Object.values(state.nodes).map((node) => node.instanceId).filter(Boolean);
	if (!ids.length) return {};
	const result = awsCli(state.region, ['ec2', 'describe-instances', '--instance-ids', ...ids, '--query', 'Reservations[].Instances[].[InstanceId,State.Name]'], { allowFailure: true });
	const rows = result.code === 0 ? (JSON.parse(result.stdout) as Array<[string, string]>) : [];
	return Object.fromEntries(Object.entries(state.nodes).map(([name, node]) => [name, rows.find(([id]) => id === node.instanceId)?.[1] ?? 'missing']));
}

async function status(asJson: boolean): Promise<void> {
	const state = readAwsState();
	if (!state) {
		if (asJson) console.log(JSON.stringify({ lab: null }));
		else say('no AWS lab in this checkout');
		return;
	}
	const instances = instanceStates(state);
	let fleet: FleetNode[] = [];
	if (instances[CONTROL.name] === 'running') {
		try {
			fleet = fleetNodes();
		} catch (error) {
			if (!asJson) note(`fleet: ${(error as Error).message.split('\n')[0]}`);
		}
	}
	const tunnels: Record<string, string> = {};
	for (const name of Object.keys(state.nodes))
		if (instances[name] === 'running') tunnels[name] = nodeExec(name, ['sh', '-c', 'wg show all latest-handshakes 2>/dev/null | wc -l'], { allowFailure: true }).stdout.trim();
	const features = { asked: state.features ?? {}, platform: instances[CONTROL.name] === 'running' ? await platformFeatures() : null };
	const hours = (Date.now() - Date.parse(state.createdAt)) / 3600_000;
	const report = { lab: state.labId, region: state.region, zone: state.availabilityZone, instanceType: state.instanceType, expiresAt: state.expiresAt, remaining: formatRemaining(state.expiresAt), instances, nodes: state.nodes, fleet, tunnels, features, publicBase: publicBase(), platformHost: PLATFORM_HOST };
	if (asJson) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}
	say(`AWS lab ${state.labId} (${state.region} ${state.availabilityZone ?? ''}, ${state.instanceType}): expires ${state.expiresAt}, ${formatRemaining(state.expiresAt)}; up ${hours.toFixed(1)} h`);
	for (const [name, node] of Object.entries(state.nodes)) note(`${name.padEnd(8)} ${String(instances[name]).padEnd(9)} ${node.instanceId.padEnd(20)} ${node.publicIp.padEnd(16)} ${node.privateIp}`);
	for (const node of fleet) note(`node ${node.name.padEnd(8)} ${String(node.status).padEnd(8)} zone=${node.zone ?? '-'} overlay=${node.privateAddress ?? '-'}`);
	for (const [name, peers] of Object.entries(tunnels)) note(`wg ${name.padEnd(8)} ${peers} peers`);
	const wrong = featureMismatches(features.asked, features.platform);
	note(`feature flags asked: ${formatFeatures(features.asked)}${wrong.length ? `; the platform does not report ${wrong.join(', ')} as asked` : ''}`);
	note(`platform: ${publicBase()} (Host: ${PLATFORM_HOST})`);
}

/** Every instance and Elastic IP tagged by any AWS lab in a region, whatever checkout made it. */
function stragglers(args: string[]): void {
	const region = flagValue(args, '--region') ?? readAwsState()?.region ?? process.env.AWS_REGION ?? DEFAULTS.region;
	const instances = JSON.parse(
		awsCli(region, ['ec2', 'describe-instances', '--filters', 'Name=tag:purpose,Values=yoal-ha-lab', 'Name=instance-state-name,Values=pending,running,stopping,stopped', '--query', 'Reservations[].Instances[].{id:InstanceId,state:State.Name,lab:Tags[?Key==`yoal-lab`]|[0].Value,node:Tags[?Key==`yoal-lab-node`]|[0].Value,expires:Tags[?Key==`expires-at`]|[0].Value}']).stdout,
	) as Array<Record<string, string>>;
	const volumes = JSON.parse(awsCli(region, ['ec2', 'describe-volumes', '--filters', 'Name=tag:purpose,Values=yoal-ha-lab', '--query', 'Volumes[].{id:VolumeId,state:State,gb:Size}']).stdout) as Array<Record<string, string>>;
	console.log(JSON.stringify({ region, instances, volumes }, null, 2));
	if (instances.length) note(`\`down\` from the checkout that made a lab, or \`aws ec2 terminate-instances --instance-ids …\` by hand`);
}

// --- down --------------------------------------------------------------------------------------

async function down(): Promise<void> {
	const state = readAwsState();
	if (!state) {
		say('no AWS lab in this checkout');
		return;
	}
	const instances = instanceStates(state);
	for (const name of Object.keys(state.nodes)) {
		if (instances[name] !== 'running') continue;
		try {
			const cleared = helperCall(name, 'POST', '/v1/faults/clear-all', {});
			note(`${name}: faults cleared (${cleared.status})`);
		} catch (error) {
			note(`${name}: could not clear faults (${(error as Error).message.split('\n')[0]!.slice(0, 120)}); destroying anyway`);
		}
	}
	for (const name of Object.keys(state.nodes)) closeSsh(name);
	if (!existsSync(TF_VARS)) writeTfvars(state);
	terraformInit();
	say(`destroying AWS lab ${state.labId}`);
	await terraformStream(['destroy', '-auto-approve', '-input=false', '-no-color', `-var-file=${TF_VARS}`], 'down');
	const left = JSON.parse(
		awsCli(state.region, ['ec2', 'describe-instances', '--filters', `Name=tag:yoal-lab,Values=${state.labId}`, 'Name=instance-state-name,Values=pending,running,stopping,stopped', '--query', 'Reservations[].Instances[].InstanceId']).stdout,
	) as string[];
	if (left.length) throw new Error(`left behind in ${state.region}: ${left.join(', ')}`);
	for (const path of [join(AWS_STATE_DIR, 'lab.json'), TF_VARS, TF_STATE, `${TF_STATE}.backup`, KNOWN_HOSTS, SSH_KEY, `${SSH_KEY}.pub`]) rmSync(path, { force: true });
	say(`AWS lab ${state.labId} down: nothing left (Terraform's provider cache stays in ${TF_DATA_DIR})`);
}

// --- faults, scenarios, shell --------------------------------------------------------------------

function fault(args: string[]): void {
	const [target, verb, ...rest] = args;
	if (!target || !verb) throw new Error('usage: lab-aws fault <node|all> <verb|list|revert <id>|clear-all> [--flags]');
	const observe = new Observer(flagValue(rest, '--observe') ?? null);
	const nodes = target === 'all' ? Object.keys(requireAwsState().nodes) : [awsNodeName(target)];
	for (const node of nodes) {
		let result: { status: number; body: any };
		if (verb === 'list') result = helperCall(node, 'GET', '/v1/faults');
		else if (verb === 'clear-all') result = helperCall(node, 'POST', '/v1/faults/clear-all', {});
		else if (verb === 'revert') result = helperCall(node, 'POST', '/v1/faults/revert', { id: rest[0] });
		else result = helperCall(node, 'POST', `/v1/faults/${verb}`, faultBody(verb, rest));
		observe.note('fault', node, { verb, status: result.status, fault: result.body?.fault?.id ?? null, params: result.body?.fault?.params ?? null });
		console.log(JSON.stringify({ node, status: result.status, ...(typeof result.body === 'object' ? result.body : { body: result.body }) }, null, 2));
		if (result.status >= 400) process.exitCode = 1;
	}
}

function awsNodeName(name: string): string {
	const node = labNode(name).name;
	awsNode(node);
	return node;
}

async function runScenario(args: string[]): Promise<void> {
	const [name, ...rest] = args;
	if (!name) throw new Error('usage: lab-aws run <scenario> [flags…], e.g. run kill-node --node lab-b');
	const file = join(REPO, 'tests/ha/scenarios', `${name.replace(/\.ts$/, '')}.ts`);
	if (!existsSync(file)) throw new Error(`no scenario ${file}`);
	requireAwsState();
	const child = Bun.spawn(['bun', file, ...rest], { env: { ...process.env, YOAL_LAB_FORM: 'aws' }, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
	process.exitCode = await child.exited;
}

function interactive(argv: string[]): void {
	const child = Bun.spawnSync(argv, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
	process.exitCode = child.exitCode ?? 1;
}

// --- main --------------------------------------------------------------------------------------

if (import.meta.main) {
	const [command = 'help', ...rest] = process.argv.slice(2);
	try {
		switch (command) {
			case 'up':
				await up(rest);
				break;
			case 'status':
				await status(rest.includes('--json'));
				break;
			case 'extend':
				await extend(rest);
				break;
			case 'run':
				await runScenario(rest);
				break;
			case 'fault':
				fault(rest);
				break;
			case 'kill':
			case 'stop':
			case 'start': {
				const node = awsNodeName(rest[0] ?? '');
				await nodePower(node, command);
				say(`${node}: ${command === 'kill' ? 'force-stopping (power cut)' : command === 'stop' ? 'stopping (orderly EC2 stop)' : `started at ${awsNode(node).publicIp}, SSH answers`}`);
				break;
			}
			case 'exec': {
				const node = awsNodeName(rest[0] ?? '');
				interactive(sshArgv(node, rest.slice(rest.indexOf('--') + 1)));
				break;
			}
			case 'ssh': {
				const node = awsNode(awsNodeName(rest[0] ?? ''));
				interactive(['ssh', ...sshOptions(node), '-t', `${SSH_USER}@${node.publicIp}`]);
				break;
			}
			case 'logs': {
				const node = awsNodeName(rest[0] ?? '');
				const unit = rest[1] && !rest[1].startsWith('--') ? rest[1] : 'yoal-*';
				interactive(sshArgv(node, ['journalctl', '--no-pager', '-n', '200', '-u', unit]));
				break;
			}
			case 'api': {
				const [method = 'GET', path = '/api/v1/projects', body] = rest;
				console.log(JSON.stringify((await api(method, path, body ? JSON.parse(body) : undefined, { allowStatus: [400, 404, 409] })).body, null, 2));
				break;
			}
			case 'down':
				await down();
				break;
			case 'stragglers':
				stragglers(rest);
				break;
			default:
				console.log((await Bun.file(import.meta.path).text()).split('*/')[0]!.replace(/^#!.*\n\/\*\*\n/, '').replace(/^ \* ?/gm, ''));
		}
	} catch (error) {
		console.error(`\x1b[31mlab-aws: ${(error as Error).message}\x1b[0m`);
		process.exitCode = 1;
	}
}
