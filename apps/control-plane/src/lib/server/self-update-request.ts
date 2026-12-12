/**
 * The Settings → Updates "update" form action: the one write a control plane that is not primary
 * may still accept, when its lease names itself (see `ControlPlaneService.acceptsSelfUpdate`).
 * It only queues a request file for the root updater; without it a node stuck on an older release
 * could be updated only from a shell.
 */
export function isSelfUpdateRequest(method: string, url: URL): boolean {
	if (method !== 'POST' || url.pathname.replace(/\/$/, '') !== '/settings/updates') return false;
	// SvelteKit takes the action from the first query key that starts with '/'.
	const action = [...url.searchParams.keys()].find((key) => key.startsWith('/'));
	return action === '/update';
}
