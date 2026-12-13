/**
 * A ticking clock for "3 min ago" and elapsed timers. Call inside a component; the interval stops
 * when the component goes away.
 */
export function useNow(intervalMs = 1000): { readonly value: number } {
	let value = $state(Date.now());
	$effect(() => {
		value = Date.now();
		const timer = setInterval(() => (value = Date.now()), intervalMs);
		return () => clearInterval(timer);
	});
	return {
		get value() {
			return value;
		}
	};
}
