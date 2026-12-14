<script lang="ts">
	import { Badge } from '#lib/components/ui/badge/index.js';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import { addressScope, type BalancerTargets } from './_lib/ha-setup.js';

	/**
	 * The Traffic step's answer for `external-lb`: the origins to add to the balancer and the probe
	 * that takes a machine out. Yoal writes nothing to the balancer, so this is the whole hand-off.
	 */
	let { balancer }: { balancer: BalancerTargets } = $props();

	const rows = $derived(
		balancer.nodes.map((node) => ({ ...node, scope: addressScope(node.address) }))
	);
	const addresses = $derived(rows.flatMap((row) => (row.address ? [row.address] : [])).join('\n'));
	const anyPrivate = $derived(rows.some((row) => row.scope === 'private'));
	const anyMissing = $derived(rows.some((row) => row.scope === 'none'));
	const probe = $derived(`http://<address>:${balancer.healthPort}${balancer.healthPath}`);
</script>

<section class="space-y-3 rounded-md border px-3 py-3 text-sm" data-testid="balancer-targets">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<div>
			<h4 class="font-medium">Add these to your balancer</h4>
			<p class="text-xs text-muted-foreground">
				Every machine that takes traffic, at the address the other machines reach it on.
			</p>
		</div>
		{#if addresses}
			<CopyButton value={addresses} label="Copy addresses" />
		{/if}
	</div>

	{#if rows.length === 0}
		<p class="text-xs text-muted-foreground">
			No machine has the ingress role yet. Give at least two machines the ingress role in the
			Machines step, then come back here.
		</p>
	{:else}
		<ul class="divide-y rounded-md border">
			{#each rows as row (row.id)}
				<li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2" data-node={row.name}>
					<span class="min-w-24 font-medium">{row.name}</span>
					<span class="font-mono text-xs">{row.address ?? 'no address'}</span>
					<span class="text-xs text-muted-foreground">{row.zone}</span>
					<span class="ml-auto flex flex-wrap gap-1">
						{#if row.scope === 'public'}
							<Badge variant="success">Public</Badge>
						{:else if row.scope === 'private'}
							<Badge variant="warning">Private</Badge>
						{:else}
							<Badge variant="danger">Unknown</Badge>
						{/if}
						{#if row.status !== 'online'}<Badge variant="neutral">{row.status}</Badge>{/if}
						{#if !row.capable}<Badge variant="danger">Agent too old for the probe</Badge>{/if}
					</span>
				</li>
			{/each}
		</ul>
	{/if}

	<dl class="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_1fr]">
		<dt class="text-muted-foreground">Forward</dt>
		<dd>TCP 80 and 443 to the same ports on each machine; UDP 443 too if you want HTTP/3.</dd>
		<dt class="text-muted-foreground">Health check</dt>
		<dd>
			HTTP <span class="font-mono">GET {probe}</span>, healthy on 200. Probe every 5 s and remove
			after 2 failures, so a draining machine is out within 15 s.
		</dd>
		<dt class="text-muted-foreground">Client address</dt>
		<dd>
			{#if balancer.proxyProtocol === 'off'}
				Apps see the balancer’s address unless you turn on PROXY protocol or trusted proxies under
				Ingress.
			{:else}
				PROXY protocol {balancer.proxyProtocol} is on: enable it on the balancer’s pool too.
			{/if}
		</dd>
	</dl>

	{#if anyPrivate}
		<p class="text-xs text-warning">
			Private addresses only work for a balancer on the same network, such as HAProxy on the host. A
			cloud balancer (Cloudflare, AWS, Hetzner) needs each machine’s public IP instead. Yoal only
			knows the WireGuard endpoint machines use to reach each other; when that is public, the public
			IP shows here.
		</p>
	{/if}
	{#if anyMissing}
		<p class="text-xs text-destructive">
			Yoal has no IP for a machine marked Unknown: add it to the balancer by hand.
		</p>
	{/if}
</section>
