import { resolve } from '$app/paths';
import BotIcon from '@lucide/svelte/icons/bot';
import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
import CloudIcon from '@lucide/svelte/icons/cloud';
import FlaskConicalIcon from '@lucide/svelte/icons/flask-conical';
import KeyRoundIcon from '@lucide/svelte/icons/key-round';
import LayoutDashboardIcon from '@lucide/svelte/icons/layout-dashboard';
import LibraryIcon from '@lucide/svelte/icons/library';
import ScrollTextIcon from '@lucide/svelte/icons/scroll-text';
import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
import SparklesIcon from '@lucide/svelte/icons/sparkles';
import SplitIcon from '@lucide/svelte/icons/split';
import WorkflowIcon from '@lucide/svelte/icons/workflow';
import type { Subnav, RouteUrl } from '#lib/nav/subnav.js';

export const AI_SUBNAV_KEY = 'ai';

const SECTIONS = [
	'overview',
	'playground',
	'servers',
	'models',
	'keys',
	'providers',
	'aliases',
	'policies',
	'automation',
	'usage',
	'logs'
] as const;
export type AiSection = (typeof SECTIONS)[number];

/** `/ai/servers/ocr` → `servers`; detail pages keep their list lit. */
export function aiSection(pathname: string): AiSection {
	const segment = pathname.split('/').filter(Boolean)[1] ?? 'overview';
	return SECTIONS.includes(segment as AiSection) ? (segment as AiSection) : 'overview';
}

/** The AI area's sections (docs/AI.md §12). */
export function aiSubnav(
	data: { aiNav: { servers: number; keys: number; providers: number; aliases: number } },
	url: RouteUrl
): Subnav {
	const counts = data.aiNav;
	return {
		key: AI_SUBNAV_KEY,
		depth: 1,
		title: 'AI',
		icon: SparklesIcon,
		back: { href: resolve('/(dashboard)/overview'), label: 'Overview' },
		active: aiSection(url.pathname),
		target: 'ai.tab',
		groups: [
			{
				id: 'start',
				items: [
					{
						id: 'overview',
						label: 'Overview',
						icon: LayoutDashboardIcon,
						href: resolve('/(dashboard)/ai')
					},
					{
						id: 'playground',
						label: 'Playground',
						icon: FlaskConicalIcon,
						href: resolve('/(dashboard)/ai/playground')
					}
				]
			},
			{
				id: 'run',
				label: 'Models',
				items: [
					{
						id: 'servers',
						label: 'Servers',
						icon: BotIcon,
						href: resolve('/(dashboard)/ai/servers'),
						count: counts.servers
					},
					{
						id: 'models',
						label: 'Catalogue',
						icon: LibraryIcon,
						href: resolve('/(dashboard)/ai/models')
					},
					{
						id: 'providers',
						label: 'Providers',
						icon: CloudIcon,
						href: resolve('/(dashboard)/ai/providers'),
						count: counts.providers
					},
					{
						id: 'aliases',
						label: 'Aliases',
						icon: SplitIcon,
						href: resolve('/(dashboard)/ai/aliases'),
						count: counts.aliases
					}
				]
			},
			{
				id: 'access',
				label: 'Access',
				items: [
					{
						id: 'keys',
						label: 'Keys',
						icon: KeyRoundIcon,
						href: resolve('/(dashboard)/ai/keys'),
						count: counts.keys
					},
					{
						id: 'policies',
						label: 'Policies',
						icon: ShieldCheckIcon,
						href: resolve('/(dashboard)/ai/policies')
					},
					{
						id: 'automation',
						label: 'Automation',
						icon: WorkflowIcon,
						href: resolve('/(dashboard)/ai/automation')
					},
					{
						id: 'usage',
						label: 'Usage',
						icon: ChartColumnIcon,
						href: resolve('/(dashboard)/ai/usage')
					},
					{
						id: 'logs',
						label: 'Logs',
						icon: ScrollTextIcon,
						href: resolve('/(dashboard)/ai/logs')
					}
				]
			}
		]
	};
}
