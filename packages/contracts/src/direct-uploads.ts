import { z } from 'zod';

/**
 * Direct uploads (docs/EDGE.md "Direct uploads", D521): Cloudflare's proxy refuses request bodies
 * over 100 MB on Free and Pro, so the hosts that take large uploads get their own DNS-only records
 * beside the proxied wildcard. Each service is opt-in because a DNS-only record publishes the
 * origin's address.
 */
export const directUploadServices = ['registry', 'storage', 'uploads'] as const;
export type DirectUploadService = (typeof directUploadServices)[number];

/**
 * An ingress whose agent serves the control plane's signed upload paths on `uploadHost`. The
 * control plane hands out upload URLs on that host only once every ingress declares this.
 */
export const DIRECT_UPLOADS_CAPABILITY = 'direct-uploads';

/** The label of the control plane's upload host; reserved in `RESERVED_SLUGS`. */
export const DIRECT_UPLOAD_LABEL = 'uploads';

/** `uploads.<contentDomain>`, one label deep so the content wildcard certificate covers it. */
export function directUploadHost(contentDomain: string): string {
	return `${DIRECT_UPLOAD_LABEL}.${contentDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')}`;
}

export const directUploadsUpdateSchema = z
	.object({
		/** The platform registry's host (`docker push` sends a layer in one request). */
		registry: z.boolean().optional(),
		/** Every public S3 endpoint, `<name>--s3.<contentDomain>`. */
		storage: z.boolean().optional(),
		/** Deploy archives, build output, pipeline artifacts, caches and backups sent to the control plane. */
		uploads: z.boolean().optional(),
	})
	.strict();
export type DirectUploadsUpdate = z.infer<typeof directUploadsUpdateSchema>;

/**
 * - `direct`: the name answers with the origin's own address.
 * - `proxied`: it still resolves to Cloudflare, so the cap applies.
 * - `missing`: it does not resolve.
 * - `conflict`: someone else's record is at the name and points elsewhere; Yoal leaves it alone.
 * - `error`: the DNS provider refused or did not answer; retried every minute.
 * - `pending`: not checked yet.
 */
export type DirectUploadHostStatus = 'direct' | 'proxied' | 'missing' | 'conflict' | 'error' | 'pending';

export interface DirectUploadHostView {
	host: string;
	service: DirectUploadService;
	status: DirectUploadHostStatus;
	/** Yoal created or switched this record, and undoes that when the service is turned off. */
	managed: boolean;
	detail: string | null;
}

export interface DirectUploadsView {
	services: Record<DirectUploadService, boolean>;
	/** Whether Yoal can write the records itself (a Cloudflare DNS token is configured). */
	automatic: boolean;
	uploadHost: string;
	/** Upload URLs use `uploadHost` right now. */
	uploadsActive: boolean;
	/** Why upload URLs still use the platform address although `uploads` is on. */
	uploadsBlocked: string | null;
	hosts: DirectUploadHostView[];
	checkedAt: string | null;
}

/** https://www.cloudflare.com/ips-v4, read 2026-12-26. */
const CLOUDFLARE_IPV4 = [
	'173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
	'108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
	'162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];

function ipv4Number(address: string): number | null {
	const parts = address.split('.').map(Number);
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
	return parts.reduce((sum, part) => sum * 256 + part, 0);
}

/** True for an address of Cloudflare's proxy: a name that resolves to it is behind the body cap. */
export function isCloudflareIpv4(address: string): boolean {
	const value = ipv4Number(address);
	if (value === null) return false;
	return CLOUDFLARE_IPV4.some((range) => {
		const [base, bits] = range.split('/') as [string, string];
		const size = 2 ** (32 - Number(bits));
		return Math.floor(value / size) === Math.floor(ipv4Number(base)! / size);
	});
}
