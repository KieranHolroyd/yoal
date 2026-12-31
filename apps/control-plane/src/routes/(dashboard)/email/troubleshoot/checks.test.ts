import { expect, test } from 'bun:test';
import { emailCheck, type EmailCheckState } from '@yoal/contracts';
import { passedLabel, splitChecks } from './checks.ts';

const check = (id: string, state: EmailCheckState) =>
	emailCheck({ id, label: id, state, affects: 'both', summary: '' });

test('problems come first, worst on top; what is fine folds away in its own order', () => {
	const { attention, fine } = splitChecks([
		check('a', 'pass'),
		check('b', 'unknown'),
		check('c', 'warn'),
		check('d', 'info'),
		check('e', 'fail'),
		check('f', 'pass')
	]);
	expect(attention.map((entry) => entry.id)).toEqual(['e', 'c', 'b']);
	expect(fine.map((entry) => entry.id)).toEqual(['a', 'd', 'f']);
	expect(passedLabel(fine)).toBe('2 checks passed, 1 note');
	expect(passedLabel([check('a', 'pass')])).toBe('1 check passed');
	expect(passedLabel([check('d', 'info')])).toBe('1 note');
});
