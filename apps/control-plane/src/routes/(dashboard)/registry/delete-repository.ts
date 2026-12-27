import type { ConfirmRequest } from '#lib/confirm.svelte.js';

/** The confirmation both registry pages show before a repository is deleted. */
export function deleteRepositoryRequest(name: string): ConfirmRequest {
	return {
		title: `Delete ${name}?`,
		description:
			'Every tag and image in it is deleted, including the ones past deployments would roll back to. This is refused while a project still uses it. A later push creates the repository again, empty. This cannot be undone.',
		confirmLabel: 'Delete repository',
		tone: 'danger',
		typeToConfirm: name
	};
}
