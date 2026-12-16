import type { ActionResult } from '$app/forms';
import { goto, type BeforeNavigate } from '$app/navigation';

export interface ConfirmRequest {
	title: string;
	description?: string;
	confirmLabel?: string;
	/** `danger` styles the confirm button as destructive. */
	tone?: 'danger' | 'default';
	/**
	 * Form action to run on confirm, e.g. `?/deleteDeployment`. Leave it out and give `run` for a
	 * choice that stays in the browser (leaving a page with unsaved work).
	 */
	action?: string;
	/** Runs on confirm instead of a form action. The dialog closes once it settles. */
	run?: () => void | Promise<void>;
	/** Runs when the person cancels or dismisses the dialog. */
	onCancel?: () => void;
	fields?: Record<string, string>;
	/** Require typing this exact text before confirming (for irreversible actions). */
	typeToConfirm?: string;
	/** Skip the default page-data refresh (e.g. when navigating away afterwards). */
	apply?: boolean;
	/** `false` skips the standard result toast, for a caller that shows its own (with an Undo). */
	toast?: boolean;
	onResult?: (result: ActionResult) => void | Promise<void>;
}

class ConfirmState {
	request = $state<ConfirmRequest | null>(null);
}

export const confirmState = new ConfirmState();

/**
 * Open the app-wide confirmation dialog for a destructive or consequential action. The browser's
 * own `confirm()` is not used anywhere in the dashboard (eslint forbids it, D363): it blocks the
 * page, cannot be styled, and reads as a warning from the browser rather than from Yoal.
 */
export function askConfirm(request: ConfirmRequest): void {
	// A request replaced before it was answered counts as cancelled.
	confirmState.request?.onCancel?.();
	confirmState.request = request;
}

/** A navigation the person already agreed to: the guard lets it through once. */
let agreed: string | null = null;

/**
 * Ask before leaving a page that would lose work, from its `beforeNavigate` callback, with Yoal's
 * dialog rather than the browser's. Cancels the navigation and asks; on confirm runs `leave` (cancel
 * the uploads, say) and goes where the person was going, the back button included. Returns whether
 * the navigation was held. Closing the tab (`type: 'leave'`) is the page's `beforeunload` to handle:
 * the browser allows only its own prompt there.
 */
export function confirmLeave(
	navigation: BeforeNavigate,
	options: { title: string; description?: string; confirmLabel?: string; leave?: () => void }
): boolean {
	const to = navigation.to?.url;
	if (navigation.type === 'leave' || !to) return false;
	const key = to.href;
	if (agreed === key) {
		agreed = null;
		return false;
	}
	navigation.cancel();
	const delta = navigation.type === 'popstate' ? navigation.delta : undefined;
	askConfirm({
		title: options.title,
		description: options.description,
		confirmLabel: options.confirmLabel ?? 'Leave',
		tone: 'danger',
		run: async () => {
			options.leave?.();
			agreed = key;
			if (delta) history.go(delta);
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- the address SvelteKit was already navigating to
			else await goto(to);
		}
	});
	return true;
}
