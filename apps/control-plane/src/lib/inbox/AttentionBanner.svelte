<script lang="ts">
	import { page } from '$app/state';
	import type { NoticeView } from '@yoal/contracts';
	import NoticeCard from './NoticeCard.svelte';
	import { inbox } from './store.svelte.js';

	/**
	 * The only banner strip in the dashboard: notices whose condition changes how the whole
	 * dashboard behaves (presentation `banner`). Everything else lives in the bell. Until the
	 * stream connects, the layout's server-rendered notices are shown so the page never flashes.
	 */
	let { initial = [], class: className = '' }: { initial?: NoticeView[]; class?: string } =
		$props();

	const source = $derived(
		inbox.loaded ? inbox.banners : initial.filter((n) => n.presentation === 'banner')
	);
	const shown = $derived(
		source.filter(
			(notice) =>
				!notice.hideOn.some(
					(path) => page.url.pathname === path || page.url.pathname.startsWith(`${path}/`)
				)
		)
	);
</script>

{#if shown.length > 0}
	<div class={className}>
		<div class="mx-auto max-w-[1320px] space-y-2">
			{#each shown as notice (notice.id)}
				<NoticeCard {notice} variant="banner" />
			{/each}
		</div>
	</div>
{/if}
