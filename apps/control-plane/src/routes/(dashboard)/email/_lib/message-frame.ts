/**
 * A received message's HTML as a document for a sandboxed frame (docs/EMAIL.md §6.4). The frame
 * runs no scripts and has no origin; this adds what the sandbox does not cover. Nothing loads from
 * the network, so opening a message tells its sender nothing: the policy blocks images, styles and
 * fonts, and the elements that could still open a connection (`<link rel="preconnect">`) are left
 * out. Runs in the browser only; `DOMParser` neither loads nor runs what it parses.
 */
export function messageFrame(html: string): { srcdoc: string; blockedImages: boolean } {
	const doc = new DOMParser().parseFromString(html, 'text/html');
	for (const element of doc.querySelectorAll(
		'script, link, meta, base, iframe, frame, object, embed, form input[type="password"]'
	))
		element.remove();
	const styles = [...doc.querySelectorAll('head style')].map((style) => style.outerHTML).join('');
	const blockedImages = [...doc.querySelectorAll('img')].some((image) =>
		/^\s*(https?:)?\/\//i.test(image.getAttribute('src') ?? '')
	);
	return {
		srcdoc: `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer"><base target="_blank"><style>:root{color-scheme:light}body{margin:16px;background:#fff;color:#111;font:14px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%}</style>${styles}</head>${doc.body?.outerHTML ?? '<body></body>'}</html>`,
		blockedImages
	};
}
