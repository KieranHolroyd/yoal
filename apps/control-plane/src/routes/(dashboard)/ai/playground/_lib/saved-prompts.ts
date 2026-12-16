/**
 * Saved playground prompts (D464): a system and user prompt with their parameters, kept in this
 * browser's `localStorage` per person and organisation. Storage can be blocked, full or hold
 * something else's JSON; each of those just means no saved prompts, never an error.
 */

export interface SavedPrompt {
	id: string;
	name: string;
	system: string;
	user: string;
	temperature: number | null;
	maxTokens: number | null;
	/** The compare columns' routes when it was saved; loading restores them when still offered. */
	models: string[];
	savedAt: number;
}

export type SavedPromptInput = Omit<SavedPrompt, 'id' | 'savedAt'>;

type Store = Pick<Storage, 'getItem' | 'setItem'>;

export const MAX_SAVED_PROMPTS = 50;
export const MAX_PROMPT_NAME = 80;
export const MAX_PROMPT_TEXT = 20_000;

/** Looked up on each call: merely touching `localStorage` throws where storage is blocked. */
const browserStore = (): Store => localStorage;

export function savedPromptsKey(userId: string, orgId: string): string {
	return `yoal:ai-playground:prompts:${userId}:${orgId}`;
}

const text = (value: unknown, max: number): string =>
	typeof value === 'string' ? value.slice(0, max) : '';

const numberOrNull = (value: unknown, min: number, max: number): number | null =>
	typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;

function revive(value: unknown): SavedPrompt | null {
	if (!value || typeof value !== 'object') return null;
	const row = value as Record<string, unknown>;
	const id = text(row.id, 64);
	const name = text(row.name, MAX_PROMPT_NAME).trim();
	if (!id || !name) return null;
	return {
		id,
		name,
		system: text(row.system, MAX_PROMPT_TEXT),
		user: text(row.user, MAX_PROMPT_TEXT),
		temperature: numberOrNull(row.temperature, 0, 2),
		maxTokens: numberOrNull(row.maxTokens, 1, 32_768),
		models: Array.isArray(row.models)
			? row.models.filter((item): item is string => typeof item === 'string').slice(0, 3)
			: [],
		savedAt: typeof row.savedAt === 'number' ? row.savedAt : 0
	};
}

export function readSavedPrompts(key: string, store: () => Store = browserStore): SavedPrompt[] {
	try {
		const raw = store().getItem(key);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.map(revive)
			.filter((item): item is SavedPrompt => item !== null)
			.slice(0, MAX_SAVED_PROMPTS);
	} catch {
		return [];
	}
}

/** Returns false when the browser would not store it (blocked or full). */
export function writeSavedPrompts(
	key: string,
	prompts: SavedPrompt[],
	store: () => Store = browserStore
): boolean {
	try {
		store().setItem(key, JSON.stringify(prompts.slice(0, MAX_SAVED_PROMPTS)));
		return true;
	} catch {
		return false;
	}
}

/**
 * `input` saved first in the list. A prompt with the same name (case-insensitive) is replaced,
 * keeping its id, so saving twice updates rather than duplicates.
 */
export function withSavedPrompt(
	prompts: SavedPrompt[],
	input: SavedPromptInput,
	now: number,
	newId: () => string = () => `p_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`
): SavedPrompt[] {
	const name = input.name.trim().slice(0, MAX_PROMPT_NAME);
	if (!name) return prompts;
	const existing = prompts.find((item) => item.name.toLowerCase() === name.toLowerCase());
	const saved: SavedPrompt = {
		id: existing?.id ?? newId(),
		name,
		system: input.system.slice(0, MAX_PROMPT_TEXT),
		user: input.user.slice(0, MAX_PROMPT_TEXT),
		temperature: numberOrNull(input.temperature, 0, 2),
		maxTokens: numberOrNull(input.maxTokens, 1, 32_768),
		models: input.models.filter(Boolean).slice(0, 3),
		savedAt: now
	};
	return [saved, ...prompts.filter((item) => item.id !== saved.id)].slice(0, MAX_SAVED_PROMPTS);
}

export function withoutSavedPrompt(prompts: SavedPrompt[], id: string): SavedPrompt[] {
	return prompts.filter((item) => item.id !== id);
}
