#!/bin/sh
# Cross-compile the server for Yoal nodes (linux/amd64) into release/, the directory you deploy.
# CGO off gives a static binary that needs nothing from the node.
set -eu
cd "$(dirname "$0")"
rm -rf release
mkdir -p release
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o release/server .
echo "built release/server ($(wc -c < release/server | tr -d ' ') bytes)"
