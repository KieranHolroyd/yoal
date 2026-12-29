import { isPrivateOrLocalHostname } from '#lib/server/assistant/config.js';
import { allowDcr, mcpAvailable, mcpResource } from '#lib/server/config.js';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

/** The address the guides fill in, and whatever about this install or organisation would stop one working. */
export const load: PageServerLoad = ({ locals }) => ({
	mcp: {
		url: mcpResource,
		/** False without HTTPS: `/mcp` answers 404 then (mcp-origin.ts). */
		available: mcpAvailable,
		/** A vendor's servers cannot reach this address, so its web app cannot connect. */
		privateAddress: isPrivateOrLocalHostname(new URL(mcpResource).hostname),
		/** Off leaves only clients that publish a metadata document (YOAL_MCP_ALLOW_DCR=0). */
		registration: allowDcr,
		grants: core.authPolicy.forOrg(locals.principal!.orgId).mcpGrants
	}
});
