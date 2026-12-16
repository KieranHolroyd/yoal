<script lang="ts">
	import {
		EDGE_REPORT_STALE_MS,
		edgeFindings,
		type EdgeStatus,
		type EdgeTone
	} from '@yoal/contracts';
	import { Badge } from '#lib/components/ui/badge/index.js';

	/**
	 * A node's edge at a glance (D442): Caddy's verdict on the current config, the last reload,
	 * whether Caddy runs in the agent's group, the soonest certificate expiry with its issuer, and the
	 * shared-certificate fetch. Problems show as their own badges; a clean edge is one "Caddy ok".
	 */
	let {
		edge,
		edgeAt,
		now = Date.now()
	}: { edge: EdgeStatus | null; edgeAt: string | null; now?: number } = $props();

	const findings = $derived(edgeFindings(edge, now));
	const stale = $derived(edgeAt !== null && now - Date.parse(edgeAt) > EDGE_REPORT_STALE_MS);
	const problems = $derived(
		findings.filter((finding) => finding.tone === 'fail' || finding.tone === 'warn')
	);
	const certificate = $derived(
		findings.find((finding) => finding.key === 'certificate' && finding.tone === 'ok')
	);
	const variant = (tone: EdgeTone) =>
		tone === 'fail'
			? 'danger'
			: tone === 'warn'
				? 'warning'
				: tone === 'ok'
					? 'success'
					: 'neutral';
	const summary = $derived(findings.map((finding) => finding.detail).join('\n'));
</script>

{#if edge}
	<div class="flex flex-wrap items-center gap-1" aria-label="Edge status">
		{#if stale}
			<Badge
				variant="neutral"
				class="text-[11px]"
				title={`Last edge report ${edgeAt}; the node has not reported since.\n${summary}`}
			>
				edge report stale
			</Badge>
		{:else if problems.length === 0}
			<Badge variant="success" class="text-[11px]" title={summary}>Caddy ok</Badge>
		{:else}
			{#each problems as finding (finding.key)}
				<Badge variant={variant(finding.tone)} class="text-[11px]" title={finding.detail}
					>{finding.label}</Badge
				>
			{/each}
		{/if}
		{#if certificate && !stale}
			<Badge variant="outline" class="text-[11px] font-normal" title={certificate.detail}
				>{certificate.label}</Badge
			>
		{/if}
	</div>
{/if}
