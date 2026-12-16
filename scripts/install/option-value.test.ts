import { describe, expect, test } from 'bun:test';
import { optionValue } from './option-value.ts';

describe('optionValue', () => {
	test('reads --flag value', () => {
		expect(optionValue(['--platform-host', 'cloud.example.com'], '--platform-host', 'x')).toBe('cloud.example.com');
	});

	test('reads --flag=value', () => {
		expect(optionValue(['--platform-host=cloud.example.com'], '--platform-host', 'x')).toBe('cloud.example.com');
	});

	test('falls back when the flag is absent', () => {
		expect(optionValue(['--yes'], '--platform-host', 'x')).toBe('x');
	});

	test('does not take a following flag as the value', () => {
		expect(optionValue(['--platform-host', '--yes'], '--platform-host', 'x')).toBe('x');
	});

	test('falls back when the flag is last with no value', () => {
		expect(optionValue(['--yes', '--platform-host'], '--platform-host', 'x')).toBe('x');
	});

	test('falls back on an empty --flag= value', () => {
		expect(optionValue(['--platform-host='], '--platform-host', 'x')).toBe('x');
	});

	test('rejects an --flag=--other value', () => {
		expect(optionValue(['--platform-host=--yes'], '--platform-host', 'x')).toBe('x');
	});

	test('does not match a flag that merely starts with the same name', () => {
		expect(optionValue(['--platform-host-extra=y'], '--platform-host', 'x')).toBe('x');
	});
});
