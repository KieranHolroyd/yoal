import { promises as fs } from 'node:fs';
import type { Heartbeat } from '@yoal/contracts';

/** Node-level stats for heartbeats. Linux `/proc` is used when present; other hosts get a subset. */
export type HeartbeatStats = NonNullable<Heartbeat['stats']>;

interface CpuTimes {
	total: number;
	idle: number;
}

export class StatsCollector {
	private readonly dataDir: string;
	private previousCpu: CpuTimes | null = null;

	constructor(dataDir: string) {
		this.dataDir = dataDir;
	}

	async collect(): Promise<HeartbeatStats> {
		const stats: HeartbeatStats = {};

		const cpu = await this.cpuPercent();
		if (cpu !== null) stats.cpuPercent = cpu;

		const memory = await memoryUsage();
		if (memory) {
			stats.memoryBytes = memory.used;
			stats.memoryTotalBytes = memory.total;
		}

		const disk = await diskUsage(this.dataDir);
		if (disk) {
			stats.diskUsedBytes = disk.used;
			stats.diskTotalBytes = disk.total;
			stats.diskFreeBytes = disk.free;
		}

		const uptime = await readFirstNumber('/proc/uptime');
		if (uptime !== null) stats.uptimeSeconds = uptime;

		const load1 = await readLoad1();
		if (load1 !== null) stats.load1 = load1;

		return stats;
	}

	private async cpuPercent(): Promise<number | null> {
		const current = await readCpuTimes();
		if (!current) return null;
		const previous = this.previousCpu;
		this.previousCpu = current;
		if (!previous) return 0;
		const totalDelta = current.total - previous.total;
		const idleDelta = current.idle - previous.idle;
		if (totalDelta <= 0) return 0;
		return Math.min(100, Math.max(0, ((totalDelta - idleDelta) / totalDelta) * 100));
	}
}

export function parseProcStatCpu(stat: string): CpuTimes | null {
	let start = 0;
	let line: string | null = null;
	while (start < stat.length) {
		const end = stat.indexOf('\n', start);
		const next = end === -1 ? stat.length : end;
		if (stat.startsWith('cpu ', start)) {
			line = stat.slice(start + 4, next);
			break;
		}
		if (end === -1) break;
		start = end + 1;
	}
	if (!line) return null;
	// user, nice, system, idle, iowait, irq, softirq, steal. Guest time is already included.
	let count = 0;
	let total = 0;
	let idle = 0;
	let index = 0;
	const length = line.length;
	while (index < length) {
		while (index < length && line.charCodeAt(index) <= 32) index += 1;
		if (index >= length) break;
		const tokenStart = index;
		while (index < length && line.charCodeAt(index) > 32) index += 1;
		const value = Number(line.slice(tokenStart, index));
		if (!Number.isFinite(value)) continue;
		if (count === 3 || count === 4) idle += value;
		total += value;
		count += 1;
	}
	if (count < 5) return null;
	return { total, idle };
}

async function readCpuTimes(): Promise<CpuTimes | null> {
	try {
		return parseProcStatCpu(await fs.readFile('/proc/stat', 'utf8'));
	} catch {
		return null;
	}
}

export function parseProcMeminfo(meminfo: string): { used: number; total: number } | null {
	let total: number | undefined;
	let available: number | undefined;
	let start = 0;
	while (start < meminfo.length && (total === undefined || available === undefined)) {
		const end = meminfo.indexOf('\n', start);
		const next = end === -1 ? meminfo.length : end;
		if (total === undefined && meminfo.startsWith('MemTotal:', start)) {
			const kb = parseProcKb(meminfo, start + 9, next);
			if (kb !== null) total = kb * 1024;
		} else if (available === undefined && meminfo.startsWith('MemAvailable:', start)) {
			const kb = parseProcKb(meminfo, start + 13, next);
			if (kb !== null) available = kb * 1024;
		}
		if (end === -1) break;
		start = end + 1;
	}
	if (!total || available === undefined) return null;
	return { total, used: Math.max(0, total - available) };
}

async function memoryUsage(): Promise<{ used: number; total: number } | null> {
	try {
		return parseProcMeminfo(await fs.readFile('/proc/meminfo', 'utf8'));
	} catch {
		return null;
	}
}

function parseProcKb(text: string, from: number, to: number): number | null {
	let index = from;
	while (index < to && text.charCodeAt(index) <= 32) index += 1;
	const start = index;
	while (index < to) {
		const code = text.charCodeAt(index);
		if (code < 48 || code > 57) break;
		index += 1;
	}
	if (index === start) return null;
	const value = Number(text.slice(start, index));
	return Number.isFinite(value) ? value : null;
}

async function diskUsage(path: string): Promise<{ used: number; total: number; free: number } | null> {
	try {
		const stat = await fs.statfs(path);
		const blockSize = Number(stat.bsize);
		const total = Number(stat.blocks) * blockSize;
		const free = Number(stat.bfree) * blockSize;
		return { used: Math.max(0, total - free), total, free };
	} catch {
		return null;
	}
}

async function readLoad1(): Promise<number | null> {
	return readFirstNumber('/proc/loadavg');
}

async function readFirstNumber(path: string): Promise<number | null> {
	try {
		const text = await fs.readFile(path, 'utf8');
		const first = Number.parseFloat(text);
		return Number.isFinite(first) ? first : null;
	} catch {
		return null;
	}
}
