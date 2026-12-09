/**
 * The fault verbs' CLI flags → the helper's structured request body, shared by every lab driver
 * (`lab.ts fault`, `aws/lab-aws.ts fault`). The helper validates again; this only maps names.
 */
import { LAB, labNode } from '../lab.config.ts';
import { fleetNodes, type FleetNode } from './api.ts';

/** Lab node names to the CIDRs a fault verb takes: the node's underlay and overlay addresses. */
function peerCidrs(names: string, fleet: () => FleetNode[]): string[] {
	const out: string[] = [];
	let cached: FleetNode[] | null = null;
	for (const name of names.split(',').filter(Boolean)) {
		if (name === 's3lab') {
			out.push(LAB.s3lab.proxyIp, LAB.s3lab.s3Ip);
			continue;
		}
		if (/^\d/.test(name)) {
			out.push(name);
			continue;
		}
		const node = labNode(name);
		out.push(node.ip);
		cached ??= fleet();
		const overlay = cached.find((candidate) => candidate.name === name)?.privateAddress;
		if (overlay) out.push(overlay);
	}
	return out;
}

export function flagValue(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] : undefined;
}

/** CLI flags → the verb's structured body. The helper validates again; this only maps names. */
export function faultBody(verb: string, args: string[], fleet: () => FleetNode[] = fleetNodes): Record<string, unknown> {
	const num = (flag: string) => (flagValue(args, flag) === undefined ? undefined : Number(flagValue(args, flag)));
	const body: Record<string, unknown> = {};
	const duration = num('--duration');
	if (duration !== undefined) body.durationS = duration;
	switch (verb) {
		case 'partition':
			body.peers = peerCidrs(flagValue(args, '--peers') ?? '', fleet);
			if (flagValue(args, '--direction')) body.direction = flagValue(args, '--direction');
			break;
		case 'netem':
			body.device = flagValue(args, '--device') ?? 'eth0';
			if (num('--delay') !== undefined) body.delayMs = num('--delay');
			if (num('--jitter') !== undefined) body.jitterMs = num('--jitter');
			if (num('--loss') !== undefined) body.lossPct = num('--loss');
			if (flagValue(args, '--peers')) body.peers = peerCidrs(flagValue(args, '--peers')!, fleet);
			break;
		case 'clock-skew':
			body.unit = flagValue(args, '--unit') ?? 'yoal-agent.service';
			body.offsetS = num('--offset');
			break;
		case 'freeze':
			body.unit = flagValue(args, '--unit') ?? 'yoal-agent.service';
			break;
		case 'kill-unit':
			body.unit = flagValue(args, '--unit');
			if (flagValue(args, '--signal')) body.signal = flagValue(args, '--signal');
			if (flagValue(args, '--mode')) body.mode = flagValue(args, '--mode');
			break;
		case 'fill-disk':
			if (flagValue(args, '--path')) body.path = flagValue(args, '--path');
			if (num('--size') !== undefined) body.sizeMb = num('--size');
			if (num('--leave-kb') !== undefined) body.leaveKb = num('--leave-kb');
			break;
		case 'block-arbiter':
			body.endpoints = [{ cidr: LAB.s3lab.proxyIp, port: LAB.s3lab.s3Port }];
			if (flagValue(args, '--action')) body.action = flagValue(args, '--action');
			break;
		case 'pause-heartbeat': {
			// By default the helper derives the agent's real control-plane address and port from the
			// agent's own config; `--endpoint <ip>:<port>` overrides it.
			const endpoint = flagValue(args, '--endpoint');
			if (endpoint) {
				const [cidr, port] = endpoint.split(':');
				body.endpoints = [{ cidr, port: Number(port) }];
			}
			break;
		}
		default:
			throw new Error(`unknown fault verb ${verb}`);
	}
	return body;
}
