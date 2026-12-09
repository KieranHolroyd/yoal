/**
 * How the lab's scripts reach a node, whichever form the lab takes. The scenarios and `lib/api.ts`
 * call these, never `docker` or `ssh` directly, so one scenario runs on either form:
 *
 * - `container` (default): `docker exec` into `yoal-w0-<node>`; power is `docker kill|stop|start`;
 *   the platform is lab-a's published port, `http://127.0.0.1:27080`.
 * - `aws` (`YOAL_LAB_FORM=aws`, tests/lab/aws): SSH to the node's public IP; power is an EC2 force
 *   stop or stop, and an EC2 start; the platform is lab-a's public IP on port 80.
 *
 * Every form keeps the same node names and underlay addresses (lab.config.ts), and sends the
 * platform's Host header (lab-a's underlay address), so nothing above this file changes.
 */
import { CONTROL, containerName } from '../lab.config.ts';
import { awsNode, powerOff, powerOn, sshArgv, sshExec } from '../aws/aws.ts';
import { docker, exec, type RunResult } from './docker.ts';

export type LabForm = 'container' | 'aws';

export function labForm(): LabForm {
	const value = process.env.YOAL_LAB_FORM ?? 'container';
	if (value !== 'container' && value !== 'aws') throw new Error(`YOAL_LAB_FORM is container or aws (got ${value})`);
	return value;
}

export interface NodeExecOptions {
	stdin?: string | Uint8Array;
	allowFailure?: boolean;
	env?: Record<string, string>;
	binary?: boolean;
}

/** Run argv as root on a lab node. */
export function nodeExec(node: string, argv: string[], options: NodeExecOptions = {}): RunResult {
	if (labForm() === 'aws') return sshExec(node, argv, options);
	return exec(containerName(node), argv, options);
}

/** argv for a long-lived process on a node that reads stdin and writes stdout (the relay). */
export function nodeSpawnArgv(node: string, argv: string[]): string[] {
	if (labForm() === 'aws') return sshArgv(node, argv);
	return ['docker', 'exec', '-i', containerName(node), ...argv];
}

/**
 * Lose a node, or bring it back. `kill` is a power cut (container: `docker kill`; AWS: an EC2 force
 * stop), `stop` an orderly shutdown, `start` boots it again.
 */
export async function nodePower(node: string, action: 'kill' | 'stop' | 'start'): Promise<void> {
	if (labForm() === 'aws') {
		if (action === 'start') await powerOn(node);
		else powerOff(node, action);
		return;
	}
	docker(action === 'stop' ? ['stop', '-t', '30', containerName(node)] : [action, containerName(node)]);
}

/** Where the host reaches lab-a's edge (the platform and every app route), Host header aside. */
export function publicBase(): string {
	if (labForm() === 'aws') return `http://${awsNode(CONTROL.name).publicIp}`;
	return `http://127.0.0.1:${CONTROL.hostHttpPort}`;
}
