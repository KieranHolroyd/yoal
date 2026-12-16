import { describe, expect, test } from 'bun:test';
import { userPoolThemeSchema } from '@yoal/contracts';
import { brandingFields, brandingTheme } from './branding.ts';

describe('user-pool branding (D419)', () => {
	test('empty fields fall back to the defaults', () => {
		const fields = { ...brandingFields({ displayName: 'Acme', logoUrl: 7 }), primaryColor: ' #4f46e5 ' };
		expect(fields.logoUrl).toBe('');
		expect(brandingTheme(fields)).toEqual({ displayName: 'Acme', primaryColor: '#4f46e5' });
		expect(brandingTheme(brandingFields({}))).toEqual({});
	});

	test('the theme schema refuses what the hosted page would drop or mis-render', () => {
		expect(userPoolThemeSchema.safeParse({ logoUrl: 'http://example.com/a.png' }).success).toBe(false);
		expect(userPoolThemeSchema.safeParse({ logoUrl: 'javascript:alert(1)' }).success).toBe(false);
		expect(userPoolThemeSchema.safeParse({ logoUrl: 'https://example.com/a.png' }).success).toBe(true);
		expect(userPoolThemeSchema.safeParse({ primaryColor: 'red' }).success).toBe(false);
		expect(userPoolThemeSchema.safeParse({ backgroundColor: '#fff;}' }).success).toBe(false);
		expect(userPoolThemeSchema.safeParse({ displayName: 'x'.repeat(81) }).success).toBe(false);
	});
});
