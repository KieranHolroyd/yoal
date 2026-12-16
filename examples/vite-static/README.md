# Vite on Yoal

A Vite single-page app with a small client-side router, built to `dist/` and deployed as a
**static site**. No server runs: Caddy on the node serves the files.

| File               | What it is                                                                 |
| ------------------ | -------------------------------------------------------------------------- |
| `index.html`       | The entry page Vite builds from                                            |
| `src/main.js`      | A tiny router: `/`, `/about`, and any other path rendered in the browser   |
| `public/yoal.json` | `{ "spa": true }`, copied to the root of `dist/` by the build              |

## Deploy

```sh
npm install
npm run build                       # → dist/
yoal deploy ./dist --project vite-demo
```

The deploy prints a preview URL and a production URL. Open `/deep/link/123` on either: there is
no such file, and the page still loads.

## What Yoal does with it

- **`"spa": true`** in `yoal.json` answers unknown paths with `index.html`, so client routes
  survive a reload. Instead of the file, you can pass `--spa` to `yoal deploy`; it merges
  `"spa": true` into the uploaded `yoal.json`.
- **Caching:** Vite puts hashes in the asset file names (`/assets/index-…js`). Yoal serves those
  with a year-long immutable cache, and revalidates `index.html` on every visit, so a new deploy
  shows up straight away.
- **Compression:** text files are precompressed (Brotli and gzip) when the release is built.
- **Redirects and headers:** add Netlify-style `public/_redirects` and `public/_headers` files.
  See *Site configuration* in the docs.

The same steps work for any build that produces a folder of files: Astro, SvelteKit with
`adapter-static`, Eleventy, Hugo or a React app.
