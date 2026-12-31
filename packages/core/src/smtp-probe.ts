import { connect } from 'node:net';

/**
 * Ask a mail server, over real SMTP, whether it would take mail for some addresses (docs/EMAIL.md
 * §9.1). The conversation stops after `RCPT TO`, so nothing is ever sent.
 */

export interface SmtpProbeInput {
	host: string;
	port: number;
	/** The name to introduce ourselves with. */
	helo: string;
	/** Checked addresses only: they go on the wire as they are. */
	recipients: readonly string[];
	timeoutMs?: number;
}

export interface SmtpProbeResult {
	/** Null when the conversation got as far as it should. */
	error: 'refused' | 'timeout' | 'dropped' | 'unexpected' | null;
	/** The first line the server sent, without its code. */
	greeting: string | null;
	starttls: boolean;
	/** One per recipient that was asked about before anything went wrong. */
	replies: Array<{ address: string; code: number; reply: string }>;
}

export type SmtpProber = (input: SmtpProbeInput) => Promise<SmtpProbeResult>;

const MAX_REPLY_BYTES = 16 * 1024;

export const probeSmtp: SmtpProber = (input) =>
	new Promise((resolve) => {
		const result: SmtpProbeResult = { error: null, greeting: null, starttls: false, replies: [] };
		const waiting = [...input.recipients];
		let stage: 'greeting' | 'ehlo' | 'mail' | 'rcpt' = 'greeting';
		let buffer = '';
		let lines: string[] = [];
		let done = false;
		const socket = connect({ host: input.host, port: input.port });
		const timer = setTimeout(() => finish('timeout'), input.timeoutMs ?? 8000);

		function finish(error: SmtpProbeResult['error']): void {
			if (done) return;
			done = true;
			clearTimeout(timer);
			result.error = error;
			if (error) socket.destroy();
			else {
				socket.end('QUIT\r\n');
				socket.setTimeout(3000, () => socket.destroy());
			}
			resolve(result);
		}
		const say = (line: string) => void socket.write(`${line}\r\n`);
		function nextRecipient(): void {
			if (waiting.length === 0) return finish(null);
			stage = 'rcpt';
			say(`RCPT TO:<${waiting[0]}>`);
		}
		function onReply(code: number, text: string[]): void {
			const reply = text.join(' ').trim().slice(0, 500);
			if (stage === 'greeting') {
				result.greeting = reply;
				if (code !== 220) return finish('unexpected');
				stage = 'ehlo';
				return say(`EHLO ${input.helo}`);
			}
			if (stage === 'ehlo') {
				if (code !== 250) return finish('unexpected');
				result.starttls = text.some((line) => /^STARTTLS\b/i.test(line));
				if (waiting.length === 0) return finish(null);
				stage = 'mail';
				return say('MAIL FROM:<>');
			}
			if (stage === 'mail') {
				// A refusal here (too many connections, say) is the answer for every address.
				if (code >= 400) {
					for (const address of waiting) result.replies.push({ address, code, reply });
					return finish(null);
				}
				return nextRecipient();
			}
			result.replies.push({ address: waiting.shift()!, code, reply });
			// 421 closes the connection: nobody else gets an answer.
			if (code === 421) {
				for (const address of waiting) result.replies.push({ address, code, reply });
				return finish(null);
			}
			nextRecipient();
		}

		socket.setEncoding('utf8');
		socket.on('data', (chunk: string) => {
			buffer += chunk;
			if (buffer.length > MAX_REPLY_BYTES || lines.length > 100) return finish('unexpected');
			let end: number;
			while (!done && (end = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, end).replace(/\r$/, '');
				buffer = buffer.slice(end + 1);
				const match = /^(\d{3})([ -]?)(.*)$/.exec(line);
				if (!match) return finish('unexpected');
				lines.push(match[3]!);
				if (match[2] === '-') continue;
				const text = lines;
				lines = [];
				onReply(Number(match[1]), text);
			}
		});
		socket.on('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED' ? 'refused' : error.code === 'ETIMEDOUT' ? 'timeout' : 'dropped'));
		socket.on('close', () => finish('dropped'));
	});
