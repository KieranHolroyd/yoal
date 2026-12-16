import { describe, expect, test } from 'bun:test';
import { clientCredentials } from '../src/http.ts';

const basic = (raw: string) => `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
const emptyForm = new URLSearchParams();

describe('clientCredentials (HTTP Basic)', () => {
	test('form-encoded id and secret are decoded', () => {
		const result = clientCredentials(basic('my%20client:s%2Fecret%3D'), emptyForm);
		expect(result).toEqual({ clientId: 'my client', clientSecret: 's/ecret=' });
	});

	test('a raw secret containing a literal % is used as-is when it is not valid percent-encoding', () => {
		const result = clientCredentials(basic('app:abc%zz'), emptyForm);
		expect(result).toEqual({ clientId: 'app', clientSecret: 'abc%zz' });
	});

	test('non-ASCII ids and secrets are decoded as UTF-8', () => {
		const result = clientCredentials(basic('café:pässwörd'), emptyForm);
		expect(result).toEqual({ clientId: 'café', clientSecret: 'pässwörd' });
	});

	test('a UTF-8 secret with a literal % falls back to the raw UTF-8 text', () => {
		const result = clientCredentials(basic('café:pässwörd%zz'), emptyForm);
		expect(result).toEqual({ clientId: 'café', clientSecret: 'pässwörd%zz' });
	});

	test('falls back to the form body when there is no Basic header', () => {
		const form = new URLSearchParams({ client_id: 'body-id', client_secret: 'body-secret' });
		expect(clientCredentials(null, form)).toEqual({ clientId: 'body-id', clientSecret: 'body-secret' });
	});
});
