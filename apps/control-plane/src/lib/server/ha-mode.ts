/**
 * HA mode's request gate (D519, docs/CLUSTERING.md "HA mode"). With HA mode off, every HA surface
 * is refused: the REST endpoints answer 409 `ha_mode_off`, and the dashboard's High availability
 * page sends the person to System → Server networking, where the switch is. The HA rows and settings
 * stay as they were, so turning the mode on again restores every surface unchanged.
 *
 * The gate reads the effective mode, which is never off while HA is in use (an HA flag, profile,
 * steering driver or armed database holds it on), so an install that runs HA always reaches the
 * commands it needs to stand it down.
 */

/** REST endpoints that exist only for high availability. */
const HA_API_PATHS: readonly RegExp[] = [
	/^\/api\/v1\/ha(?:\/|$)/,
	/^\/api\/v1\/cluster\/certificates(?:\/|$)/,
	/^\/api\/v1\/databases\/[^/]+\/(?:failover|switchover|durability|members)(?:\/|$)/,
	/^\/api\/v1\/projects\/[^/]+\/ha-target(?:\/|$)/
];

/** Dashboard pages that exist only for high availability. */
const HA_PAGE_PATHS: readonly RegExp[] = [/^\/settings\/high-availability(?:\/|$)/];

export type HaModeGate = { kind: 'api' } | { kind: 'page'; location: string } | null;

/** What to do with a request while HA mode is off; null lets it through. */
export function haModeGate(pathname: string, haMode: boolean): HaModeGate {
	if (haMode) return null;
	if (HA_API_PATHS.some((pattern) => pattern.test(pathname))) return { kind: 'api' };
	if (HA_PAGE_PATHS.some((pattern) => pattern.test(pathname)))
		return { kind: 'page', location: '/settings/clustering?ha=off' };
	return null;
}

export const HA_MODE_OFF_MESSAGE =
	'High availability is turned off on this install (HA mode). A platform admin can turn it on in System → Server networking.';
