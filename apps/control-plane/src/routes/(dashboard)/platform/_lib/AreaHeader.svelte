<script lang="ts">
	import ServerCogIcon from '@lucide/svelte/icons/server-cog';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import { roleBadge } from '../../settings/_lib/roles.js';
	import { AREA_LABELS, type SectionArea } from '../../settings/_lib/sections.js';

	/**
	 * The page header of the two configuration areas (D317). It follows the area, not the URL:
	 * Platform sections that still live under `/settings/…` are headed "Platform", and so is
	 * Platform → Overview, which sits outside the settings layout and draws this itself.
	 */
	let {
		area,
		data
	}: {
		area: SectionArea;
		/** The dashboard layout's data. */
		data: {
			org: { name: string };
			user: { name: string };
			role: string;
			platform: { hostname: string };
			can: { administerPlatform: boolean };
		};
	} = $props();
</script>

<PageHeader
	target={`page.${area}`}
	eyebrow={area === 'platform' ? data.platform.hostname : data.org.name}
	title={AREA_LABELS[area]}
	description={area === 'platform'
		? 'This Yoal install, for the people who run it: its machines, where data lives and how it is backed up, the services every organisation shares, and the organisations on it.'
		: 'You, and the organisation you are signed in to.'}
>
	<span class="flex items-center gap-2 text-sm text-muted-foreground">
		Signed in as <span class="font-medium text-foreground">{data.user.name}</span>
		{#if area === 'settings'}
			<Badge variant={roleBadge(data.role)} class="capitalize">{data.role}</Badge>
		{:else if data.can.administerPlatform}
			<!-- An organisation role says nothing about the install, so Platform names the platform one. -->
			<Badge variant="outline"><ServerCogIcon />Platform admin</Badge>
		{/if}
	</span>
</PageHeader>
