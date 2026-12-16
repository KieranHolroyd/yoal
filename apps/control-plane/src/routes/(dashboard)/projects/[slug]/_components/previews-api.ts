import type { PreviewSettingsUpdate, PreviewSettingsView, PullRequestPreviewView } from '@yoal/contracts';
import { HttpError } from '#lib/query.js';

/**
 * The pull request previews REST API (`/api/v1/projects/:slug/previews/*`, D400–D409), called
 * with the session cookie. Errors carry the server's message, or the first zod issue for a 422.
 */

export const previewKeys = {
	all: (slug: string) => ['previews', slug] as const,
	list: (slug: string) => ['previews', slug, 'list'] as const,
	settings: (slug: string) => ['previews', slug, 'settings'] as const
};

const base = (slug: string) => `/api/v1/projects/${encodeURIComponent(slug)}/previews`;

async function request<T>(url: string, init: RequestInit & { fallback: string }, body?: unknown): Promise<T> {
	const { fallback, ...rest } = init;
	const response = await fetch(url, {
		...rest,
		headers: {
			accept: 'application/json',
			...(body === undefined ? {} : { 'content-type': 'application/json' })
		},
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	if (!response.ok) {
		let message = `${fallback} (${response.status}).`;
		try {
			const data = (await response.json()) as { message?: unknown; issues?: Array<{ path?: unknown[]; message?: unknown }> };
			if (typeof data?.message === 'string' && data.message) message = data.message;
			else if (Array.isArray(data?.issues) && data.issues[0]) {
				const issue = data.issues[0];
				const path = Array.isArray(issue.path) && issue.path.length ? `${issue.path.join('.')}: ` : '';
				message = `${path}${String(issue.message ?? fallback)}`;
			}
		} catch {
			// Not JSON; keep the status message.
		}
		throw new HttpError(response.status, message);
	}
	return (await response.json()) as T;
}

export const listPreviews = (slug: string, signal?: AbortSignal) =>
	request<{ previews: PullRequestPreviewView[] }>(base(slug), { signal, fallback: 'Could not load pull requests' }).then((data) => data.previews);

export const previewSettings = (slug: string, signal?: AbortSignal) =>
	request<PreviewSettingsView>(`${base(slug)}/settings`, { signal, fallback: 'Could not load preview settings' });

export const savePreviewSettings = (slug: string, input: PreviewSettingsUpdate) =>
	request<PreviewSettingsView>(`${base(slug)}/settings`, { method: 'PATCH', fallback: 'Could not save preview settings' }, input);

export const teardownPreview = (slug: string, number: number) =>
	request<PullRequestPreviewView>(`${base(slug)}/${number}`, { method: 'DELETE', fallback: 'Could not remove the preview' });

/** A preview is still working while queued or building. */
export const previewActive = (state: PullRequestPreviewView['state']) => state === 'queued' || state === 'building';
