import { afterEach, expect, test } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { probeSmtp } from './smtp-probe.ts';

// The questions Email → Troubleshoot asks the mail server (docs/EMAIL.md §9.1). `yoal-mail`'s own
// answers are covered in packages/mail/src/inbound.test.ts.

let server: Server | undefined;
const heard: string[] = [];
afterEach(() => {
	server?.close();
	server = undefined;
	heard.length = 0;
});

async function serve(greeting: string | null, answer: (line: string, socket: Socket) => string | null = () => '250 ok'): Promise<number> {
	server = createServer((socket) => {
		if (greeting) socket.write(`${greeting}\r\n`);
		socket.on('error', () => {});
		socket.on('data', (chunk) => {
			for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
				heard.push(line);
				const reply = answer(line, socket);
				if (reply) socket.write(`${reply}\r\n`);
			}
		});
	});
	await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
	return (server.address() as { port: number }).port;
}
const ask = (port: number, recipients = ['a@x.test', 'b@x.test'], timeoutMs = 2000) => probeSmtp({ host: '127.0.0.1', port, helo: 'mx1.x.test', recipients, timeoutMs });

test('asks about each address and never sends a message', async () => {
	const port = await serve('220 mx1.x.test ESMTP', (line) =>
		line.startsWith('EHLO') ? '250-hello\r\n250-STARTTLS\r\n250 SIZE 100' : line.includes('b@x.test') ? '550 5.1.1 No such user here' : '250 ok',
	);
	expect(await ask(port)).toEqual({
		error: null,
		greeting: 'mx1.x.test ESMTP',
		starttls: true,
		replies: [
			{ address: 'a@x.test', code: 250, reply: 'ok' },
			{ address: 'b@x.test', code: 550, reply: '5.1.1 No such user here' },
		],
	});
	await Bun.sleep(20);
	expect(heard).toEqual(['EHLO mx1.x.test', 'MAIL FROM:<>', 'RCPT TO:<a@x.test>', 'RCPT TO:<b@x.test>', 'QUIT']);
});

test('a reply split over packets is still one reply', async () => {
	const port = await serve('220 mx1.x.test', (line, socket) => {
		if (!line.startsWith('EHLO')) return '250 ok';
		socket.write('250-he');
		setTimeout(() => socket.write('llo\r\n250 STARTTLS\r\n'), 20);
		return null;
	});
	expect(await ask(port, ['a@x.test'])).toMatchObject({ error: null, starttls: true, replies: [{ code: 250 }] });
});

test('a server that hangs up with 421 answers for everybody left', async () => {
	const port = await serve('220 mx1.x.test', (line, socket) => {
		if (!line.startsWith('RCPT')) return '250 ok';
		socket.end('421 4.7.0 Too many\r\n');
		return null;
	});
	expect((await ask(port)).replies.map((entry) => entry.code)).toEqual([421, 421]);
});

test('says why there was no conversation', async () => {
	const closed = await serve(null);
	server!.close();
	expect((await ask(closed)).error).toBe('refused');
	expect((await ask(await serve(null), [], 100)).error).toBe('timeout');
	server!.close();
	expect(await ask(await serve('554 go away'))).toMatchObject({ error: 'unexpected', greeting: 'go away' });
	server!.close();
	expect((await ask(await serve('SSH-2.0-OpenSSH'))).error).toBe('unexpected');
});
