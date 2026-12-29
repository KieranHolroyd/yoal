<script lang="ts">
	import PageHeader from '../../../_lib/PageHeader.svelte';
	import ScheduleForm from '../../_lib/ScheduleForm.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
</script>

<svelte:head>
	<title>Edit {data.schedule.name} · Scheduled jobs · Yoal</title>
</svelte:head>

<div class="mx-auto max-w-4xl space-y-6">
	<PageHeader
		eyebrow="Scheduled jobs"
		title="Edit {data.schedule.name}"
		description="Only the fields you change are saved."
	/>
	<ScheduleForm schedule={data.schedule} choices={data.choices} />
</div>
