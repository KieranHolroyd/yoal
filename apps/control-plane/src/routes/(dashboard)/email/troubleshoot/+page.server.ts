import type { EmailAddressDiagnosis, EmailDiagnosis } from '@yoal/contracts';
import { CoreError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { emailCan } from '../_lib/forms.server.js';
import type { PageServerLoad } from './$types';

type Answer<T> = { report: T; error: null } | { report: null; error: string };

/** A streamed promise must never reject: the page shows what went wrong instead. */
async function answer<T>(run: () => Promise<T>): Promise<Answer<T>> {
	try {
		return { report: await run(), error: null };
	} catch (caught) {
		if (caught instanceof CoreError) return { report: null, error: caught.message };
		console.error('[email] troubleshoot:', caught);
		return { report: null, error: 'The check failed. Try again in a minute.' };
	}
}

/**
 * Email → Troubleshoot (docs/EMAIL.md §9.1, D542). Both reports ask DNS and the mail server, so
 * they are streamed: the page is there at once and fills in.
 */
export const load: PageServerLoad = ({ locals, url, depends }) => {
	depends('yoal:email-troubleshoot');
	const principal = locals.principal!;
	const address = (url.searchParams.get('address') ?? '').trim().slice(0, 320);
	const denied = !emailCan(principal).read;
	return {
		denied,
		address,
		overall: denied ? null : answer<EmailDiagnosis>(() => core.email.diagnosis.run(principal)),
		single:
			denied || !address
				? null
				: answer<EmailAddressDiagnosis>(() => core.email.diagnosis.address(principal, address))
	};
};
