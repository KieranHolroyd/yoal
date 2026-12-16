import { inbox } from './store.svelte.js';
import { toast } from './toast.js';

/** How long "Mark all read" can be taken back (D372). */
export const MARK_ALL_UNDO_MS = 5_000;

/**
 * "Mark all read" from the bell or the Notifications page, with an Undo on the toast for about
 * five seconds. Undo marks unread exactly the notifications this call changed (the server lists
 * them), so anything already read before stays read.
 */
export async function markAllRead(): Promise<void> {
	let newlyRead: string[];
	try {
		({ newlyRead } = await inbox.mark('all', 'read'));
	} catch (error) {
		toast.error(error instanceof Error ? error.message : 'Could not mark them read.', {
			record: false
		});
		return;
	}
	if (newlyRead.length === 0) return;
	toast.success(
		newlyRead.length === 1
			? 'Marked 1 notification read'
			: `Marked ${newlyRead.length} notifications read`,
		{
			record: false,
			duration: MARK_ALL_UNDO_MS,
			action: {
				label: 'Undo',
				onClick: () => {
					inbox
						.mark(newlyRead, 'unread')
						.catch(() => toast.error('Could not mark them unread again.', { record: false }));
				}
			}
		}
	);
}
