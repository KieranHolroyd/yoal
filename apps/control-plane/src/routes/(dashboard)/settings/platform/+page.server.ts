import { fail } from '@sveltejs/kit';
import {
	NODE_SETTINGS,
	PLATFORM_CONFIG_SECRET_KEYS,
	PLATFORM_SETTINGS,
	PLATFORM_SETTING_PAIRS,
	type PlatformConfigKey,
	type PlatformSettingSection
} from '@yoal/contracts';
import { nodes } from '@yoal/db';
import { core } from '#lib/server/core.js';
import { currentSection } from '#lib/server/platform-config.js';
import { failStatus, formRawString, formString, toFormFailure } from '../../_lib/errors.js';
import { collect, configState, fieldFailure, queueConfig, requireOwnerPage } from '../_platform.server.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Platform → Environment → Values (docs/OPS.md §2): every valued `yoal.env` setting that has no page of its own,
 * one card per section of `PLATFORM_SETTINGS`. Booleans are on Platform → Environment → Switches; the platform
 * object store is on Platform → High availability. Saving goes through the root helper, which
 * restarts the control plane and puts the old file back if it does not come up.
 */

const SECTIONS: PlatformSettingSection[] = ['signin', 'certificates', 'platform', 'ha'];

export const load: PageServerLoad = ({ locals, url }) => {
	const principal = requireOwnerPage(locals);
	const nodeRows = core.ctx.db.select({ id: nodes.id, name: nodes.name }).from(nodes).all();
	// The edge node picker, in the order the table returned (read before the sort below).
	const edgeNodeOptions = nodeRows.map((node) => ({ value: node.id, label: `${node.name} (${node.id})` }));
	const scopeParam = url.searchParams.get('node');
	const scope = scopeParam && nodeRows.some((node) => node.id === scopeParam) ? scopeParam : 'fleet';
	return {
		...configState(),
		nodeEnv: {
			scope,
			nodes: nodeRows.sort((a, b) => a.name.localeCompare(b.name)),
			view: core.nodeEnv.view(principal, scope),
			settings: NODE_SETTINGS.map(({ key, component, label, description, input, options, placeholder, defaultText }) => ({
				key,
				component,
				label,
				description,
				input,
				options: options ?? null,
				placeholder: placeholder ?? null,
				defaultText
			}))
		},
		// HA mode off (D519): the control-plane addresses card is HA-only, so it is not shown.
		sections: SECTIONS.filter((section) => section !== 'ha' || core.ctx.cluster.haModeEnabled()).map((section) => ({
			section,
			current: currentSection(section),
			settings: PLATFORM_SETTINGS.filter((spec) => spec.section === section).map(
				({ key, label, description, input, options, placeholder, defaultText }) => ({
					key,
					label,
					description,
					input,
					// The edge node is picked from the fleet.
					options: key === 'YOAL_EDGE_NODE_ID' ? edgeNodeOptions : (options ?? null),
					placeholder: placeholder ?? null,
					defaultText,
					secret: PLATFORM_CONFIG_SECRET_KEYS.has(key)
				})
			)
		}))
	};
};

export const actions: Actions = {
	/** A node's agent.env settings, or the fleet default (node-settings.ts). No restart here: each agent restarts itself. */
	saveNodeEnv: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const data = await request.formData();
		const scope = formString(data, 'scope') || 'fleet';
		const set: Record<string, string> = {};
		const clear: string[] = [];
		for (const spec of NODE_SETTINGS) {
			const secret = spec.input === 'secret' || spec.input === 'file';
			const value = secret ? formRawString(data, spec.key).trim() : formString(data, spec.key);
			if (value) set[spec.key] = value;
			if (secret && formString(data, `clear:${spec.key}`) === '1') clear.push(spec.key);
		}
		try {
			core.nodeEnv.save(principal, scope, { set, clear });
		} catch (cause) {
			return fail(failStatus(cause), toFormFailure(cause));
		}
		return {
			success:
				scope === 'fleet'
					? 'Saved. Each node’s agent applies it within a minute and restarts itself.'
					: 'Saved. The node’s agent applies it within a minute and restarts itself.'
		};
	},
	save: async ({ request, locals }) => {
		const data = await request.formData();
		const section = formString(data, 'section') as PlatformSettingSection;
		if (!SECTIONS.includes(section)) return fail(400, { message: 'Unknown settings section.' });
		const specs = PLATFORM_SETTINGS.filter((spec) => spec.section === section);
		const { set, unset, fieldErrors } = collect(
			specs.map((spec) => ({
				field: spec.key,
				key: spec.key as PlatformConfigKey,
				value: spec.input === 'secret' ? formRawString(data, spec.key) : formString(data, spec.key),
				secret: spec.input === 'secret',
				label: spec.label
			}))
		);
		// A secret left blank keeps its saved value, so a pair counts it as set when it is saved.
		for (const pair of PLATFORM_SETTING_PAIRS) {
			if (!pair.every((key) => specs.some((spec) => spec.key === key))) continue;
			const present = pair.filter((key) => key in set || (!unset.includes(key) && Boolean(process.env[key])));
			if (present.length > 0 && present.length < pair.length) {
				const missing = pair.find((key) => !present.includes(key))!;
				fieldErrors[missing] = `Set ${specs.find((spec) => spec.key === missing)?.label ?? missing} too, or clear both.`;
			}
		}
		// Removing a pair: clearing the visible half removes the secret half too.
		for (const pair of PLATFORM_SETTING_PAIRS)
			for (const key of pair)
				if (unset.includes(key))
					for (const other of pair)
						if (other !== key && !(other in set) && !unset.includes(other) && process.env[other]) unset.push(other);
		if (Object.keys(fieldErrors).length) return fieldFailure(fieldErrors);
		if (Object.keys(set).length === 0 && unset.every((key) => !process.env[key]))
			return { success: 'Nothing changed; the settings already match.' };
		return queueConfig(
			locals,
			{ action: 'configure', section, set, unset },
			'Saving. The control plane restarts with the new settings in a few seconds.'
		);
	}
};
