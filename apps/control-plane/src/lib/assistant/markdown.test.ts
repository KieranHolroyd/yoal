import { describe, expect, test } from 'bun:test';
import { parseMarkdown } from './markdown';

function headingText(source: string): string | undefined {
	const block = parseMarkdown(source)[0];
	if (block?.type !== 'heading') return undefined;
	return block.children
		.map((child) => ('text' in child ? child.text : ''))
		.join('');
}

describe('parseMarkdown headings', () => {
	test('keeps a # that is part of a word', () => {
		expect(headingText('# Learn C#')).toBe('Learn C#');
	});

	test('strips a closing sequence preceded by whitespace', () => {
		expect(headingText('# Title #')).toBe('Title');
		expect(headingText('## Title ##  ')).toBe('Title');
	});
});
