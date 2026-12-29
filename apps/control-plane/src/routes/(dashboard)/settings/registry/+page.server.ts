import { error, fail } from '@sveltejs/kit';
import { hasPermission } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Settings → Registry logins: this organisation's logins for registries elsewhere (docs/REGISTRY.md
 * R2). The registry Yoal runs is set up in System settings → Image registry; its repositories, tags
 * and CI trusts are on /registry.
 */
export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal!;
	if (!hasPermission(principal, 'image:pull'))
		error(403, 'You need permission to pull images to see registry credentials.');
	return {
		credentials: core.registryCredentials.list(principal),
		canEdit: hasPermission(principal, 'image:credentials')
	};
};

function string(data: FormData, name: string): string {
	return String(data.get(name) ?? '').trim();
}

export const actions: Actions = {
	add: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		try {
			const credential = core.registryCredentials.create(principal, {
				name: string(data, 'name'),
				registry: string(data, 'registry'),
				username: string(data, 'username'),
				password: String(data.get('password') ?? '')
			});
			return {
				success: `Saved ${credential.name}. Nodes pull ${credential.registry} images with it from the next deploy or retry.`
			};
		} catch (cause) {
			return fail(400, { message: (cause as Error).message });
		}
	},

	update: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const username = string(data, 'username');
		const password = String(data.get('password') ?? '');
		try {
			const credential = core.registryCredentials.update(principal, string(data, 'name'), {
				...(username ? { username } : {}),
				...(password ? { password } : {})
			});
			return { success: `Updated ${credential.name}.` };
		} catch (cause) {
			return fail(400, { message: (cause as Error).message });
		}
	},

	remove: async ({ request, locals }) => {
		const principal = locals.principal!;
		const name = string(await request.formData(), 'name');
		try {
			core.registryCredentials.remove(principal, name);
			return { success: `Deleted ${name}. Running containers keep the image they already pulled.` };
		} catch (cause) {
			return fail(400, { message: (cause as Error).message });
		}
	}
};
