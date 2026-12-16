import type { StudioSavedQuerySave, StudioSavedQueryView } from '@yoal/contracts';

/** Saved queries (D412) live on the server, per person and database; this is the browser side. */
function savedPath(database: string, id?: string): string {
	const base = `/databases/${encodeURIComponent(database)}/studio/saved`;
	return id ? `${base}?id=${encodeURIComponent(id)}` : base;
}

async function failure(response: Response): Promise<Error> {
	try {
		const body = (await response.json()) as { message?: string; issues?: { message: string }[] };
		const message = body.message ?? body.issues?.[0]?.message;
		if (message) return new Error(message);
	} catch {
		// Not JSON.
	}
	return new Error(`The request failed (HTTP ${response.status}).`);
}

export async function listSaved(database: string): Promise<StudioSavedQueryView[]> {
	const response = await fetch(savedPath(database));
	if (!response.ok) throw await failure(response);
	return (await response.json()) as StudioSavedQueryView[];
}

export async function saveQuery(database: string, query: StudioSavedQuerySave): Promise<StudioSavedQueryView> {
	const response = await fetch(savedPath(database), {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(query)
	});
	if (!response.ok) throw await failure(response);
	return (await response.json()) as StudioSavedQueryView;
}

export async function deleteSaved(database: string, id: string): Promise<void> {
	const response = await fetch(savedPath(database, id), { method: 'DELETE' });
	if (!response.ok) throw await failure(response);
}
