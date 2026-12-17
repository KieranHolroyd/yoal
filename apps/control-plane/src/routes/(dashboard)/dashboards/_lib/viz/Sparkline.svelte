<script lang="ts">
	/**
	 * A decorative trend under a stat value; the number above is the readable value. It is a
	 * plain SVG path, so pages that show a sparkline do not pull the charting library into their
	 * chunk. Missing samples (null) break the line instead of bridging the gap.
	 */
	let { values, color, height }: { values: Array<number | null>; color: string; height: number } =
		$props();

	/** Plot width in SVG user units; the SVG stretches to its container. */
	const WIDTH = 100;

	const present = $derived(values.filter((value): value is number => value !== null));
	const lo = $derived(Math.min(0, ...present));
	const hi = $derived(Math.max(lo + 1e-9, ...present));

	// A one-unit inset each side, like the old chart margin, so the line's end caps are not clipped.
	const scaleX = (index: number) => 1 + (index / Math.max(1, values.length - 1)) * (WIDTH - 2);
	// Same domain as before: the baseline is the minimum, the top is 5% above the maximum, and
	// the plot keeps a one-unit inset top and bottom.
	const scaleY = (value: number) => {
		const span = hi * 1.05 - lo;
		const t = span > 0 ? (value - lo) / span : 0;
		return 1 + (1 - t) * (height - 2);
	};

	/** Contiguous runs of present samples, so a null splits the line. */
	const runs = $derived.by(() => {
		const out: Array<Array<[number, number]>> = [];
		let run: Array<[number, number]> = [];
		values.forEach((value, index) => {
			if (value === null) {
				if (run.length) out.push(run);
				run = [];
				return;
			}
			run.push([scaleX(index), scaleY(value)]);
		});
		if (run.length) out.push(run);
		return out;
	});

	const linePath = $derived(
		runs
			.map((run) =>
				run.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join('')
			)
			.join('')
	);

	const fillPath = $derived(
		runs
			.map((run) => {
				const base = scaleY(lo);
				const [firstX] = run[0]!;
				const [lastX] = run[run.length - 1]!;
				return (
					`M${firstX} ${base}` +
					run.map(([x, y]) => `L${x} ${y}`).join('') +
					`L${lastX} ${base}Z`
				);
			})
			.join('')
	);
</script>

{#if present.length > 1}
	<div aria-hidden="true">
		<svg width="100%" {height} viewBox="0 0 {WIDTH} {height}" preserveAspectRatio="none" class="block">
			<path d={fillPath} fill={color} fill-opacity="0.15" />
			<path
				d={linePath}
				fill="none"
				stroke={color}
				stroke-width="1.5"
				stroke-linejoin="round"
				vector-effect="non-scaling-stroke"
			/>
		</svg>
	</div>
{/if}
