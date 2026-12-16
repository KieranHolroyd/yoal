# Examples

Each folder is a small app you can deploy to Yoal as it is, with the exact commands in its
README. Start with the quickstart (`packages/docs/content/getting-started/quickstart.md`) if
you do not have a Yoal install and a signed-in `yoal` CLI yet.

| Example | Stack | Runtime | What it covers |
| --- | --- | --- | --- |
| [`vite-static`](vite-static) | Vite, plain JavaScript | Static site | A built `dist/` folder, single-page app routing with `yoal.json`, hashed-asset caching |
| [`nextjs-standalone`](nextjs-standalone) | Next.js 16 (App Router), React 19 | Process app, Node.js engine | `output: "standalone"`, assembling the release, `yoal deploy --include-node-modules`, scale to zero |
| [`go-binary`](go-binary) | Go, standard library | Process app | Cross-compiling a static linux/amd64 binary, adopting the activated socket (fd 3), scale to zero |
| [`node-http`](node-http) | Node.js, no dependencies | Process app, Node.js engine | `engine: "node"`, the `start` script as the command, socket activation without code changes |
| [`php-frankenphp`](php-frankenphp) | PHP on FrankenPHP | Process app | The opt-in FrankenPHP runtime, a Caddyfile that binds the inherited socket |
| [`python-function`](python-function) | Python (Pyodide) | Function | A Python Worker on workerd, dependencies vendored with `pywrangler` |
| [`function-suite`](function-suite) | TypeScript, Workers APIs | Function | Every binding a function can reach (KV, D1, R2, queues, Durable Objects, cron, RPC), with an end-to-end test |
| [`v2-stress`](v2-stress) | Bun, no dependencies | Process app and container | A stress and smoke test for process and container workloads: secrets, `/data`, environments, git builds, domains |

## Runtimes in one line each

- **Static site**: a folder of files served by Caddy. Every deploy gets a preview URL; promote and
  rollback move a pointer.
- **Function**: a Workers-style module (`wrangler.jsonc`) on a pinned workerd runtime. Yoal
  bundles it, so Wrangler is not needed to deploy.
- **Process app**: your own server in a sandboxed systemd unit on the node. It listens on the
  socket Yoal passes (fd 3, so it can scale to zero) or on `PORT`. The node runs what is in the
  release; it never runs `npm install` or a compiler.
- **Container**: an OCI image run by Podman, for anything that needs its own userland.

The docs pages *Static sites*, *Functions* and *Apps and containers* cover each runtime in full.
