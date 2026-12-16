// A tiny client-side router. Every path is rendered in the browser, so the server must answer
// unknown paths with index.html: that is what "spa": true in public/yoal.json does on Yoal.
const pages = {
	'/': () => `<h1>Vite on Yoal</h1><p>A static build deployed with <code>yoal deploy ./dist</code>.</p>`,
	'/about': () => `<h1>About</h1><p>Hashed assets under <code>/assets/</code> are cached for a year; <code>index.html</code> is revalidated on every visit.</p>`,
};

function render() {
	const page = pages[location.pathname];
	document.getElementById('app').innerHTML = page
		? page()
		: `<h1>Client route</h1><p>No file exists at <code>${location.pathname.replace(/[<>&]/g, '')}</code>. Yoal served <code>index.html</code> and this script rendered the page.</p>`;
}

document.addEventListener('click', (event) => {
	const link = event.target.closest('a[data-link]');
	if (!link) return;
	event.preventDefault();
	history.pushState(null, '', link.getAttribute('href'));
	render();
});
window.addEventListener('popstate', render);
render();
