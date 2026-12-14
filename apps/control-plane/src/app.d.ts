// See https://svelte.dev/docs/kit/types#app.d.ts
import type { Principal } from '@yoal/contracts';
import type { Session } from '#lib/server/auth.js';

declare global {
	/** Repository-root VERSION at build time (vite.config.ts). */
	const __YOAL_VERSION__: string;

	namespace App {
		interface Error {
			/** Errors → Server errors issue id, on unexpected (5xx) errors. */
			errorId?: string;
		}
		interface Locals {
			user?: Session['user'];
			session?: Session['session'];
			principal?: Principal;
		}
	}
}

export {};
