import {
	featureEnvKey,
	systemToggleChanges,
	type FeatureName,
	type HaInitFlagChange,
	type HaInitRequest,
	type Principal
} from '@yoal/contracts';
import { core } from './core.js';
import { turnOnGate } from '../../routes/(dashboard)/settings/high-availability/_lib/ha-setup.js';

/**
 * The HA setup's Turn on step as one server function (D257, D301): which `YOAL_FEATURE_*` lines
 * the plan still needs, as the Platform → Environment → Switches `configure` request's `set`/`unset`. The
 * dashboard's `enableFeatures` action and `POST /api/v1/ha/apply-flags` (what `yoal ha init`
 * calls) both use it, then queue the request through `queuePlatformConfig`, so the rules (the
 * plan's permission, the arbiter gate for `CONTROL_STANDBY`, "already running") are one copy.
 *
 * A permission failure throws (the caller turns it into its own 403); every other refusal is a
 * result with a status and a stable `code` the CLI can act on.
 */
export type HaTurnOnRefusal = 'arbiter' | 'nothing-to-change' | 'restart-needed';

export type HaTurnOnChange =
	| {
			ok: true;
			flags: HaInitFlagChange[];
			set: Record<string, string>;
			unset: string[];
			/** True when every changed flag goes on (the profile's Turn on), false for Turn off. */
			on: boolean;
			message: string;
	  }
	| { ok: false; status: number; code: HaTurnOnRefusal; message: string };

export async function planHaFeatureChange(
	principal: Principal,
	input: Omit<HaInitRequest, 'apply'>
): Promise<HaTurnOnChange> {
	core.haInit.plan(principal, input); // permission first, before the probe writes
	await core.haDoctor.probeArbiter();
	const view = core.haInit.plan(principal, input);
	// Never turn the control-plane standby on before the arbiter works: it would refuse
	// every change, this dashboard's included (`turnOnGate`).
	const gate = turnOnGate(view);
	if (!gate.enabled)
		return { ok: false, status: 409, code: 'arbiter', message: gate.reason ?? 'Finish Shared storage first.' };
	const flags = view.flagsToChange;
	if (flags.length === 0)
		return {
			ok: false,
			status: 400,
			code: 'nothing-to-change',
			message: 'The running control plane already has these features.'
		};
	const { set, unset } = systemToggleChanges(
		Object.fromEntries(flags.map((flag) => [featureEnvKey(flag.name as FeatureName), flag.value])),
		process.env
	);
	if (Object.keys(set).length + unset.length === 0)
		return {
			ok: false,
			status: 409,
			code: 'restart-needed',
			message:
				'yoal.env already holds these lines, but the running control plane has not read them. Restart it: systemctl restart yoal-control-plane.'
		};
	const on = flags.every((flag) => flag.value);
	return {
		ok: true,
		flags,
		set: set as Record<string, string>,
		unset,
		on,
		message: `Turning ${flags.length} ${flags.length === 1 ? 'feature' : 'features'} ${on ? 'on' : 'off'}. The dashboard restarts for a few seconds.`
	};
}
