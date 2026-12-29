<script lang="ts">
	import PageHeader from '../../_lib/PageHeader.svelte';
	import ScheduleForm from '../_lib/ScheduleForm.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
</script>

<svelte:head>
	<title>New schedule · Scheduled jobs · Yoal</title>
</svelte:head>

<div class="mx-auto max-w-4xl space-y-6">
	<PageHeader
		eyebrow="Scheduled jobs"
		title="New schedule"
		description="Pick when it runs and what it calls. You can test it from its page once it is saved."
	/>
	<ScheduleForm choices={data.choices} />
</div>
