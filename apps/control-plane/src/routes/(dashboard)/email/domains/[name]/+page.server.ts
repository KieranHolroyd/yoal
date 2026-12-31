import { error, fail, redirect } from '@sveltejs/kit';
import { CoreError } from '@yoal/core';
import type { EmailDomainView } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { failStatus, formBoolean, formString, toFormFailure } from '../../../_lib/errors.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, params }) => {
	let domain: EmailDomainView;
	try {
		domain = core.email.getDomain(locals.principal!, params.name);
	} catch (caught) {
		if (caught instanceof CoreError) error(caught.status, caught.message);
		throw caught;
	}
	// Streamed: the DNS lookups (D417) fill the Deliverability card after the page renders.
	const deliverability = core.email.deliverability(locals.principal!, params.name).catch(() => null);
	// The breadcrumb shows the name as typed (mono), not capitalised.
	return { domain, deliverability, crumbLabel: null };
};

export const actions: Actions = {
	check: async ({ locals, params }) => {
		try {
			const domain = await core.email.checkDomain(locals.principal!, params.name);
			const missing = domain.records.filter((record) => record.required && !record.ok).length;
			return {
				success:
					domain.status === 'verified'
						? `${domain.name} is verified.`
						: `${missing} required ${missing === 1 ? 'record is' : 'records are'} still missing. DNS can take a few minutes to update.`
			};
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	sending: async ({ request, locals, params }) => {
		const sending = formBoolean(await request.formData(), 'sending');
		try {
			await core.email.updateDomain(locals.principal!, params.name, { sending });
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		return {
			success: sending
				? `Sending from ${params.name} is on.`
				: `Sending from ${params.name} is off; sends from it are refused with from_not_verified.`
		};
	},

	receiving: async ({ request, locals, params }) => {
		const form = await request.formData();
		const receiving = formBoolean(form, 'receiving');
		const replaceMx = formBoolean(form, 'replaceMx');
		let domain: EmailDomainView;
		try {
			domain = await core.email.updateDomain(locals.principal!, params.name, {
				receiving,
				...(replaceMx ? { replaceMx } : {})
			});
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		if (!receiving)
			return { success: `${params.name} no longer receives mail. Its addresses are kept.` };
		const mx = domain.records.find((record) => record.purpose === 'mx');
		return {
			success: `Receiving for ${params.name} is on.`,
			...(mx && !mx.ok && !mx.managed
				? { warning: 'Publish the MX record listed under DNS records; no mail arrives until then.' }
				: {})
		};
	},

	startRamp: async ({ request, locals, params }) => {
		const days = Number(formString(await request.formData(), 'days') || 7);
		try {
			const domain = await core.email.startDmarcRamp(locals.principal!, params.name, { days });
			return {
				success: domain.dmarcRamp
					? `DMARC ramp started at ${domain.dmarcRamp.label}; the next stage is due in ${domain.dmarcRamp.days} days.`
					: 'DMARC ramp started.'
			};
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	stopRamp: async ({ locals, params }) => {
		try {
			core.email.stopDmarcRamp(locals.principal!, params.name);
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		return { success: 'DMARC ramp stopped. The published record is unchanged.' };
	},

	delete: async ({ locals, params }) => {
		try {
			await core.email.deleteDomain(locals.principal!, params.name);
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		redirect(303, '/email/domains');
	}
};
