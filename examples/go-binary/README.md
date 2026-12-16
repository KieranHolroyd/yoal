# Go on Yoal

A standard-library Go web server deployed as a **process app**: you compile it on your machine,
deploy the binary, and Yoal runs it in a sandboxed systemd unit. The node needs no Go toolchain.

| File            | What it is                                                                    |
| --------------- | ----------------------------------------------------------------------------- |
| `main.go`       | The app: JSON on `/`, `ok` on `/health`, graceful shutdown on `SIGTERM`       |
| `build.sh`      | Cross-compiles a static linux/amd64 binary into `release/server`              |
| `workload.json` | The project's workload spec: run `./server`, socket activation, idle stop    |

## How it listens

With socket activation on (the default), Yoal holds the listening socket and passes it to the app
as file descriptor 3 with `LISTEN_FDS=1`. `listen()` in `main.go` adopts it in a few lines of
standard library code, so the app can **scale to zero**: the unit stops after five idle minutes
(`idleStopSeconds: 300`) and the next request starts it again. With `"socketActivation": false`,
Yoal sets `PORT` and `HOST=127.0.0.1` instead, and the same code listens there. Locally,
`go run .` listens on `:3000`.

## 1. Build

Yoal nodes are linux/amd64. Cross-compiling with `CGO_ENABLED=0` gives a static binary:

```sh
./build.sh          # → release/server
```

Only `release/` is deployed. The binary keeps its execute bit through the upload and on the node
(the CLI zips it as mode 0755), and `command: ["./server"]` runs it from the release directory.
An older `yoal` CLI zips every file as 0644; if the unit fails with `Permission denied`, update
the CLI (`npm install -g @yoal/cli`) and deploy again.

## 2. Create the project and its runtime

Create a project with runtime **process** (dashboard, `POST /api/v1/projects`, or the
`create_project` MCP tool), then send `workload.json`:

```sh
curl -X PUT "https://$YOAL_HOST/api/v1/projects/go-demo/workload" \
  -H "Authorization: Bearer $YOAL_TOKEN" -H 'Content-Type: application/json' \
  --data @workload.json
```

Or open **Runtime → Configure runtime**, set **Command** to `./server`, keep socket activation on
and set **Scale to zero after** to `300`.

## 3. Deploy

```sh
yoal deploy ./release --project go-demo
```

The deployment's preview URL answers with the JSON from `/`. `"listening": "activated socket
(fd 3)"` shows the socket handoff worked.

## Notes

- **Writable data** goes in the unit's state directory, not the release, which is mounted
  read-only. See *Apps and containers* in the docs.
- **cgo**: with `CGO_ENABLED=1` the binary links the node's libc, so build it on the same
  distribution as your nodes (Debian 13 or Ubuntu 24.04), or keep cgo off.
- **Another language** (Rust, Zig, a .NET single-file build): the same steps work for any
  static linux/amd64 executable. Adopt fd 3 when `LISTEN_FDS` is set, or turn socket activation
  off and listen on `PORT`.
