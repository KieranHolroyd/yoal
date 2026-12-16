// Rendered on every request, so the timestamp shows the server is running (and when it woke up).
export const dynamic = 'force-dynamic';

const startedAt = new Date();

export default function Home() {
	return (
		<main>
			<h1>Next.js on Yoal</h1>
			<p>
				This page was rendered on the server at <time>{new Date().toISOString()}</time>, by a process
				that started at <time>{startedAt.toISOString()}</time> on Node.js {process.versions.node}.
			</p>
			<p>
				The app scales to zero after five idle minutes. Reload after a while and the start time moves.
			</p>
		</main>
	);
}
