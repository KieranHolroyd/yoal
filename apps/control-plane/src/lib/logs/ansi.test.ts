import { describe, expect, test } from 'bun:test';
import { parseAnsi } from './ansi';

const ESC = '\u001b';

describe('parseAnsi colon sub-parameters (ITU T.416)', () => {
	test('curly underline 4:3 is underline, not underline + italic', () => {
		const [segment] = parseAnsi(`${ESC}[4:3mwavy${ESC}[0m`);
		expect(segment?.text).toBe('wavy');
		expect(segment?.style?.underline).toBe(true);
		expect(segment?.style?.italic).toBeUndefined();
	});

	test('truecolour with empty colour-space id keeps the RGB values', () => {
		const [segment] = parseAnsi(`${ESC}[38:2::255:128:0morange${ESC}[0m`);
		expect(segment?.style?.fg).toBe('rgb(255, 128, 0)');
	});

	test('truecolour without a colour-space id reads r, g, b directly', () => {
		const [segment] = parseAnsi(`${ESC}[38:2:255:128:0morange${ESC}[0m`);
		expect(segment?.style?.fg).toBe('rgb(255, 128, 0)');
	});

	test('256-colour colon form reads the palette index', () => {
		const [segment] = parseAnsi(`${ESC}[38:5:208mx${ESC}[0m`);
		expect(segment?.style?.fg).toBe('rgb(255, 135, 0)');
	});

	test('semicolon form is unchanged', () => {
		const [segment] = parseAnsi(`${ESC}[38;2;255;128;0;1mx${ESC}[0m`);
		expect(segment?.style?.fg).toBe('rgb(255, 128, 0)');
		expect(segment?.style?.bold).toBe(true);
	});

	test('mixed separators in one sequence apply each code once', () => {
		const [segment] = parseAnsi(`${ESC}[1;4:3;3mx${ESC}[0m`);
		expect(segment?.style?.bold).toBe(true);
		expect(segment?.style?.underline).toBe(true);
		expect(segment?.style?.italic).toBe(true);
	});
});
