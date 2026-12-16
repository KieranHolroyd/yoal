import CpuIcon from '@lucide/svelte/icons/cpu';
import GaugeIcon from '@lucide/svelte/icons/gauge';
import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
import MemoryStickIcon from '@lucide/svelte/icons/memory-stick';
import { formatBytes, formatDuration, plural } from '../format.js';
import type { Stat } from '../service/sections.js';
import type { FleetResources } from '../../overview/resources.js';
import { percentOf, type ResourceTrend } from './history.js';

/**
 * The four live figures (CPU, memory, disk, load) from the last heartbeats, shared by the overview
 * and the Resources page. `trend` adds the last hour as a sparkline under each (D518).
 */
export function liveResourceStats(
	fleet: FleetResources | undefined,
	trend?: ResourceTrend | null
): Stat[] {
	if (!fleet || fleet.reporting === 0) return [];
	const many = fleet.reporting > 1;
	const memPct = percentOf(fleet.memoryUsedBytes, fleet.memoryTotalBytes);
	const diskPct = percentOf(fleet.diskUsedBytes, fleet.diskTotalBytes);
	const hot = (spot: { name: string; pct: number } | null) =>
		spot ? `busiest: ${spot.name} at ${spot.pct.toFixed(0)}%` : null;
	return [
		{
			label: many ? 'CPU (fleet)' : 'CPU',
			value: fleet.cpuPercent === null ? '—' : `${fleet.cpuPercent.toFixed(0)}%`,
			icon: CpuIcon,
			meter: fleet.cpuPercent,
			trend: trend?.cpu ?? null,
			caption:
				hot(fleet.busiest.cpu) ??
				(fleet.cpus !== null
					? `${fleet.cpus} logical ${plural(fleet.cpus, 'CPU')}`
					: 'Share of all cores in use')
		},
		{
			label: 'Memory',
			value: formatBytes(fleet.memoryUsedBytes),
			unit: fleet.memoryTotalBytes ? `/ ${formatBytes(fleet.memoryTotalBytes)}` : undefined,
			icon: MemoryStickIcon,
			meter: memPct,
			trend: trend?.memory ?? null,
			caption:
				hot(fleet.busiest.memory) ??
				(memPct !== null && fleet.memoryTotalBytes !== null && fleet.memoryUsedBytes !== null
					? `${memPct.toFixed(0)}% used · ${formatBytes(fleet.memoryTotalBytes - fleet.memoryUsedBytes)} available`
					: 'Not reported')
		},
		{
			label: 'Disk',
			value: formatBytes(fleet.diskUsedBytes),
			unit: fleet.diskTotalBytes ? `/ ${formatBytes(fleet.diskTotalBytes)}` : undefined,
			icon: HardDriveIcon,
			meter: diskPct,
			trend: trend?.disk ?? null,
			caption:
				hot(fleet.busiest.disk) ??
				(diskPct !== null && fleet.diskTotalBytes !== null && fleet.diskUsedBytes !== null
					? `${formatBytes(fleet.diskTotalBytes - fleet.diskUsedBytes)} free on the data volume`
					: 'Not reported')
		},
		{
			label: 'Load (1 min)',
			value: fleet.load1 === null ? '—' : fleet.load1.toFixed(2),
			unit: fleet.cpus !== null ? `/ ${fleet.cpus} ${plural(fleet.cpus, 'CPU')}` : undefined,
			icon: GaugeIcon,
			meter: fleet.load1 !== null && fleet.cpus ? (fleet.load1 / fleet.cpus) * 100 : null,
			trend: trend?.load ?? null,
			caption:
				fleet.uptimeSeconds === null
					? undefined
					: many
						? `Last restart ${formatDuration(fleet.uptimeSeconds)} ago`
						: `Up ${formatDuration(fleet.uptimeSeconds)}`
		}
	];
}
