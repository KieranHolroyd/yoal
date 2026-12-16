<script lang="ts">
	import PoolShell from '../_lib/PoolShell.svelte';
	import type { LayoutProps } from './$types';

	let { data, children }: LayoutProps = $props();
</script>

<PoolShell theme={data.pool.theme} name={data.pool.name} issuer={data.pool.issuer}>
	{@render children()}
</PoolShell>
