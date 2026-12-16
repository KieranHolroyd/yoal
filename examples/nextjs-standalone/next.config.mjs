/** @type {import('next').NextConfig} */
const nextConfig = {
	// Copies the server and only the dependencies it uses into .next/standalone, so the release
	// runs with plain `node server.js` and no `npm install` on the node.
	output: 'standalone',
	// This app is its own root. Without these, Next.js may pick a parent directory with a lockfile
	// (such as the Yoal repository) and nest server.js deeper inside .next/standalone.
	outputFileTracingRoot: import.meta.dirname,
	turbopack: { root: import.meta.dirname },
};

export default nextConfig;
