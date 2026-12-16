import { describe, expect, test } from 'bun:test';
import { MAX_SHARE_PRESET_DAYS, sharePresetExpiry } from './share-expiry.js';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

describe('share link day presets', () => {
	test('a day count becomes an ISO instant that many days ahead', () => {
		expect(sharePresetExpiry('7', NOW)).toBe(new Date(NOW + 7 * 86_400_000).toISOString());
		expect(sharePresetExpiry('1', NOW)).toBe(new Date(NOW + 86_400_000).toISOString());
	});

	test('the longest preset is accepted', () => {
		expect(sharePresetExpiry(String(MAX_SHARE_PRESET_DAYS), NOW)).not.toBeNull();
	});

	test('counts beyond the bound are rejected instead of overflowing Date', () => {
		expect(sharePresetExpiry(String(MAX_SHARE_PRESET_DAYS + 1), NOW)).toBeNull();
		expect(sharePresetExpiry('999999999999', NOW)).toBeNull();
		expect(sharePresetExpiry('99999999999999999999999', NOW)).toBeNull();
	});

	test('zero and non-digit values are not presets', () => {
		expect(sharePresetExpiry('0', NOW)).toBeNull();
		expect(sharePresetExpiry('-3', NOW)).toBeNull();
		expect(sharePresetExpiry('custom', NOW)).toBeNull();
		expect(sharePresetExpiry('', NOW)).toBeNull();
	});
});
