import { goto } from '$app/navigation';
import { toast as sonner, type ExternalToast } from 'svelte-sonner';
import { isTerminalActivity, type ActivityView, type NotificationSeverity } from '@yoal/contracts';
import { doneWord, inbox } from './store.svelte.js';
import { activitySummary } from './format.js';

/**
 * The dashboard's only way to show a toast (docs/NOTIFICATIONS.md §8.3). Same calls as
 * svelte-sonner, so pages read the same, but every result also lands in the notification
 * centre's "This session" list: a toast that disappeared can be read again from the bell.
 *
 * - `toast.activity(id)` shows one live toast for a server job (progress, then the result, with
 *   a Details action that opens it in the centre). It replaces page-local progress cards.
 * - Pass `{ record: false }` for chatter that is not worth keeping ("Copied to the clipboard").
 */

type Options = ExternalToast & { record?: boolean; href?: string | null };
type Message = string;

/** Clipboard and similar confirmations stay out of the session log. */
const EPHEMERAL = /^(copied|could not copy)\b/i;

function record(severity: NotificationSeverity, message: Message, options?: Options): void {
	if (options?.record === false || typeof message !== 'string' || EPHEMERAL.test(message)) return;
	const description = typeof options?.description === 'string' ? options.description : null;
	inbox.record({ severity, title: message, body: description, href: options?.href ?? null });
}

function strip(options?: Options): ExternalToast | undefined {
	if (!options) return undefined;
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	const { record: _record, href: _href, ...rest } = options;
	return rest;
}

function base(message: Message, options?: Options) {
	record('info', message, options);
	return sonner(message, strip(options));
}

/** Follow a server activity with one toast until it finishes. */
function activity(id: string, options: { title?: string; quiet?: boolean } = {}): () => void {
	const toastId = `act-${id}`;
	let done = false;
	const details = {
		label: 'Details',
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the activity page for an id
		onClick: () => void goto(`/activity/${encodeURIComponent(id)}`)
	};
	const render = (view: ActivityView) => {
		if (done) return;
		const title = options.title ?? view.title;
		if (!isTerminalActivity(view.status)) {
			if (!options.quiet)
				sonner.loading(title, {
					id: toastId,
					description: activitySummary(view),
					action: details,
					duration: Number.POSITIVE_INFINITY
				});
			return;
		}
		done = true;
		const text = `${title} ${doneWord(view.status)}`;
		const description =
			view.status === 'succeeded'
				? (view.message ?? undefined)
				: (view.error ?? view.message ?? undefined);
		const show =
			view.status === 'succeeded'
				? sonner.success
				: view.status === 'failed'
					? sonner.error
					: sonner.warning;
		show(text, {
			id: toastId,
			description,
			action: details,
			duration: view.status === 'succeeded' ? 5000 : 12000
		});
		// The server publishes the follower notification; no session entry needed.
		queueMicrotask(() => stop());
	};
	const stop = inbox.watch(id, render);
	return () => {
		stop();
		if (!done) sonner.dismiss(toastId);
	};
}

export const toast = Object.assign(base, {
	success: (message: Message, options?: Options) => {
		record('success', message, options);
		return sonner.success(message, strip(options));
	},
	error: (message: Message, options?: Options) => {
		record('critical', message, options);
		return sonner.error(message, strip(options));
	},
	warning: (message: Message, options?: Options) => {
		record('warning', message, options);
		return sonner.warning(message, strip(options));
	},
	info: (message: Message, options?: Options) => {
		record('info', message, options);
		return sonner.info(message, strip(options));
	},
	message: (message: Message, options?: Options) => {
		record('info', message, options);
		return sonner.message(message, strip(options));
	},
	/** Progress toasts are not recorded; the success/error that replaces them (same `id`) is. */
	loading: (message: Message, options?: Options) => sonner.loading(message, strip(options)),
	dismiss: sonner.dismiss,
	promise: sonner.promise,
	activity
});
