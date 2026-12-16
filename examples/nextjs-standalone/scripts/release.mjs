// Assemble release/ from a `next build` with output: "standalone". Next.js leaves the static
// assets and public/ out of .next/standalone on purpose (a CDN usually serves them); here the
// Next.js server serves them too, so they are copied next to server.js.
import { cpSync, existsSync, rmSync } from 'node:fs';

const standalone = '.next/standalone';
if (!existsSync(`${standalone}/server.js`)) {
	console.error('No .next/standalone/server.js: run `npm run build` first (next.config.mjs sets output: "standalone").');
	process.exit(1);
}
rmSync('release', { recursive: true, force: true });
// dereference: the CLI skips symlinks, so copy what they point at.
cpSync(standalone, 'release', { recursive: true, dereference: true });
cpSync('.next/static', 'release/.next/static', { recursive: true });
if (existsSync('public')) cpSync('public', 'release/public', { recursive: true });
console.log('release/ is ready: yoal deploy ./release --project <name> --include-node-modules');
