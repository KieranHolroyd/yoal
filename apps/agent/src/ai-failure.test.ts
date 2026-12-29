import { describe, expect, test } from 'bun:test';
import { aiFailureReason } from './ai-failure.ts';

const reason = (...messages: string[]) => aiFailureReason(messages.map((message) => ({ message })), 512);

/** Lines as they came out of the journal on a real node, 2026-12-29. */
describe('aiFailureReason', () => {
	test('out of memory names the limit', () => {
		expect(reason('model loaded', "yoal-workload-ais_1.service: Failed with result 'oom-kill'.")).toBe(
			'It ran out of memory (its limit is 512 MB). Give the server more memory.',
		);
	});

	test('a pull failure names the image', () => {
		expect(
			reason(
				'Error: unable to copy from source docker://ghcr.io/kieranholroyd/yoal-whisper:1.1: initializing source: reading manifest 1.1: denied',
				'Main process exited, code=exited, status=125/n/a',
			),
		).toStartWith('The node could not download the engine image: unable to copy from source docker://ghcr.io/');
	});

	test('a crash points at the processor', () => {
		expect(reason('\u001b[32m INFO\u001b[0m Starting', 'Main process exited, code=exited, status=139/n/a')).toContain(
			'does not support this server\'s processor',
		);
	});

	test('a Python traceback becomes its last line, not Podman noise', () => {
		expect(
			reason(
				'Traceback (most recent call last):',
				'    import requests',
				"ModuleNotFoundError: No module named 'requests'",
				'container died e0f7673a (image=x, name=y, io.error=1)',
				'Main process exited, code=exited, status=1/FAILURE',
			),
		).toBe("The engine reported: ModuleNotFoundError: No module named 'requests'");
	});

	test('says nothing it does not know', () => {
		expect(reason('Loading weights')).toBeNull();
		expect(reason('Main process exited, code=exited, status=3/NOTIMPLEMENTED')).toContain('exit code 3');
	});
});
