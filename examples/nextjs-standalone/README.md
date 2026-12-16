# Next.js on Yoal

A Next.js (App Router) app built with `output: "standalone"` and deployed as a **Node.js process
app** (`engine: "node"`). The standalone build holds the server and only the dependencies it
uses, so the node runs `node server.js` and never runs `npm install`. With socket activation on,
the node's Node.js preload moves Next.js's `listen()` onto the socket systemd passes, so the app
**scales to zero** after five idle minutes and starts again on the next request.

| File                    | What it is                                                              |
| ----------------------- | ----------------------------------------------------------------------- |
| `app/page.js`           | A server-rendered page that shows when it rendered and when the process started |
| `app/api/health/route.js` | `ok` on `/api/health`, the health check                               |
| `next.config.mjs`       | `output: "standalone"`, with the tracing root pinned to this directory  |
| `scripts/release.mjs`   | Assembles `release/`: the standalone server plus `.next/static` and `public/` |
| `workload.json`         | The workload spec: Node.js engine, `node server.js`, socket activation, idle stop |

## 1. Build the release

```sh
npm install
npm run build        # next build → .next/standalone
npm run release      # → release/ (server.js, node_modules, .next, public)
```

`npm start` runs `release/server.js` locally on port 3000, the same way the node will.

Next.js leaves `.next/static` and `public/` out of the standalone folder on purpose, so a CDN
can serve them. Here the Next.js server serves them too, so `release.mjs` copies them next to
`server.js`. It also copies symlinks as files, because the CLI skips symlinks.

## 2. Create the project and its runtime

The node needs the pinned Node.js, which the installer adds by default (`--no-node` skips it).
Create a project with runtime **process**, then send `workload.json`:

```sh
curl -X PUT "https://$YOAL_HOST/api/v1/projects/next-demo/workload" \
  -H "Authorization: Bearer $YOAL_TOKEN" -H 'Content-Type: application/json' \
  --data @workload.json
```

Or open **Runtime → Configure runtime**, choose **Engine: Node.js**, set **Command** to
`node server.js`, keep socket activation on and set **Scale to zero after** to `300`.

The command is `node server.js` rather than blank: there is no `start` script in the release's
`package.json`, and `npm start` would start the app without the activated socket.

## 3. Deploy

```sh
yoal deploy ./release --project next-demo --include-node-modules
```

`--include-node-modules` matters: `yoal deploy` skips `node_modules` directories unless you ask,
and the standalone server cannot start without its traced dependencies. This release is about
1,100 files and 35 MB unzipped (12 MB zipped), well inside the 20,000-file and 500 MB limits.

## Notes

- `HOSTNAME=127.0.0.1` in `workload.json` keeps the server on loopback if you ever turn socket
  activation off (then Yoal sets `PORT`, and Next.js reads `HOSTNAME`, not `HOST`).
- The release is mounted read-only. Next.js writes its incremental cache (ISR and the fetch
  cache) under `.next/cache`, inside the release. This example renders every request
  (`dynamic = 'force-dynamic'`) and writes nothing; an app that uses ISR needs a `cacheHandler`
  that writes to the unit's state directory or to a shared store.
