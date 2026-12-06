import { describe, expect, test } from 'bun:test';
import { StudioError } from '../../protocol.ts';
import {
	assertReadOnlyAllowed,
	containsWriteStage,
	likeToRegex,
	parseCommand,
} from './commands.ts';
import { prepareChange } from './index.ts';

function refusedReadOnly(input: string): boolean {
	try {
		assertReadOnlyAllowed(parseCommand(input));
		return false;
	} catch (error) {
		return error instanceof StudioError && error.code === 'read_only';
	}
}

describe('read-only allowlist', () => {
	test('refuses writes, admin commands and unknown commands', () => {
		for (const input of [
			'{"insert":"c","documents":[{"a":1}]}',
			'{"update":"c","updates":[{"q":{},"u":{"$set":{"a":1}}}]}',
			'{"delete":"c","deletes":[{"q":{},"limit":0}]}',
			'{"drop":"c"}',
			'{"dropDatabase":1}',
			'{"eval":"1"}',
			'{"findAndModify":"c","query":{},"remove":true}',
			'{"createIndexes":"c","indexes":[]}',
			'{"mapReduce":"c"}',
			'{"Find":"c"}',
			'{"explain":{"delete":"c","deletes":[]}}',
			'{"explain":{"update":"c","updates":[]}}',
		])
			expect(refusedReadOnly(input), input).toBe(true);
	});

	test('refuses $out and $merge at any depth', () => {
		for (const input of [
			'{"aggregate":"c","pipeline":[{"$out":"x"}],"cursor":{}}',
			'{"aggregate":"c","pipeline":[{"$merge":{"into":"x"}}],"cursor":{}}',
			'{"aggregate":"c","pipeline":[{"$facet":{"a":[{"$merge":{"into":"x"}}]}}],"cursor":{}}',
			'{"aggregate":"c","pipeline":[{"$lookup":{"from":"d","pipeline":[{"$out":"x"}],"as":"y"}}],"cursor":{}}',
			'{"aggregate":"c","pipeline":[{"$unionWith":{"coll":"d","pipeline":[{"$facet":{"z":[{"$out":"x"}]}}]}}],"cursor":{}}',
			'{"explain":{"aggregate":"c","pipeline":[{"$out":"x"}],"cursor":{}}}',
		])
			expect(refusedReadOnly(input), input).toBe(true);
		// A field merely named like a stage value is fine; only keys count.
		expect(containsWriteStage([{ $match: { note: '$out' } }])).toBe(false);
	});
});

describe('browse filters', () => {
	test('LIKE patterns escape regex metacharacters', () => {
		expect(likeToRegex('a.b%_(x)')).toBe('^a\\.b.*.\\(x\\)$');
		expect(new RegExp(likeToRegex('50%')).test('50% off')).toBe(true);
		expect(new RegExp(likeToRegex('a.c')).test('abc')).toBe(false);
	});
});

describe('apply preparation and connection', () => {
	test('refuses a missing _id, an _id change and operator field names', () => {
		expect(() => prepareChange({ op: 'delete', key: {} })).toThrow(StudioError);
		expect(() => prepareChange({ op: 'update', key: { _id: 1 }, values: { _id: 2 }, original: {} })).toThrow(StudioError);
		expect(() => prepareChange({ op: 'update', key: { _id: 1 }, values: { $set: 1 }, original: {} })).toThrow(StudioError);
		expect(() => prepareChange({ op: 'insert', values: { 'a.b': 1 } })).toThrow(StudioError);
		expect(prepareChange({ op: 'insert', values: { _id: 'x', a: 1 } })).toEqual({ op: 'insert', doc: { _id: 'x', a: 1 } });
	});
});
