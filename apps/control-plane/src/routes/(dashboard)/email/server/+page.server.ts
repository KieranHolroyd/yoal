import { core } from '#lib/server/core.js';
import { canConfigurePlatform, currentSection } from '#lib/server/platform-config.js';
import {
	loadMailServer,
	mailNodeIp,
	mailServerActions,
	requirePlatformAdmin
} from '../_lib/mail-server.server.js';
import { checkReverseDns } from '../_lib/reverse-dns.server.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Email → Mail server (docs/EMAIL.md §3.3, §10), platform admin only: the mail node, the mail
 * domain, the global pause, the spam filter, reverse DNS (checked live), the platform DNS records, the host names,
 * this organisation's sandbox state and limits, and how the platform's own mail goes out.
 */
export const load: PageServerLoad = ({ locals }) => {
	const principal = requirePlatformAdmin(locals);
	const server = loadMailServer(principal);
	const ip = mailNodeIp();
	const relay = currentSection('email');
	return {
		...server,
		reverseDns:
			server.settings.nodeId && ip ? checkReverseDns(ip, server.settings.hostnames.helo) : null,
		reverseIp: ip,
		/**
		 * Sign-in links, invites and alerts: Yoal Email from the sender chosen in Notifications when
		 * the mail node can take them, else the platform SMTP relay (D238, D22).
		 */
		platformMail: {
			route: core.email.platformMailRoute(),
			relay: relay.configured
				? {
						host: relay.values.YOAL_SMTP_HOST ?? '',
						port: relay.values.YOAL_SMTP_PORT ?? '587',
						from: relay.values.YOAL_SMTP_FROM ?? null
					}
				: null,
			canEdit: canConfigurePlatform(principal),
			platformDkim: core.email
				.platformRecords()
				.some((record) => record.type === 'TXT' && record.name.includes('._domainkey.'))
		}
	};
};

export const actions: Actions = mailServerActions;
