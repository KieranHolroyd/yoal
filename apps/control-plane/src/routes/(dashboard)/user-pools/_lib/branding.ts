import type { UserPoolTheme } from '@yoal/contracts';

/** The Branding dialog's text fields: every theme field as a string, empty for "default". */
export interface BrandingFields {
	displayName: string;
	primaryColor: string;
	backgroundColor: string;
	logoUrl: string;
}

export function brandingFields(theme: UserPoolTheme | Record<string, unknown>): BrandingFields {
	const text = (key: string) => {
		const value = (theme as Record<string, unknown>)[key];
		return typeof value === 'string' ? value : '';
	};
	return {
		displayName: text('displayName'),
		primaryColor: text('primaryColor'),
		backgroundColor: text('backgroundColor'),
		logoUrl: text('logoUrl')
	};
}

/** The theme to validate and save: empty fields are left out, so they fall back to the defaults. */
export function brandingTheme(fields: BrandingFields): Record<string, string> {
	const theme: Record<string, string> = {};
	for (const [key, value] of Object.entries(fields)) {
		const trimmed = value.trim();
		if (trimmed) theme[key] = trimmed;
	}
	return theme;
}
