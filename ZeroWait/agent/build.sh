#!/usr/bin/env bash
# Builds the demo downloads into dist/. Runs on macOS or Linux and needs Go.
# Usage: ./build.sh [version]
set -euo pipefail
cd "$(dirname "$0")"
version="${1:-0.1.0}"
rm -rf dist && mkdir -p dist/ZeroWait-Windows dist/ZeroWait-Mac dist/tmp
flags=(-trimpath -ldflags "-s -w -X main.version=$version")
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build "${flags[@]}" -o dist/ZeroWait-Windows/zerowait.exe .
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build "${flags[@]}" -o dist/tmp/arm64 .
CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build "${flags[@]}" -o dist/tmp/amd64 .
# One Mac file for both Apple silicon and Intel.
go run github.com/randall77/makefat@7ddd0e42c8442593c87c1705a5545099604008e5 dist/ZeroWait-Mac/zerowait dist/tmp/arm64 dist/tmp/amd64
chmod +x dist/ZeroWait-Mac/zerowait
cp packaging/windows/* dist/ZeroWait-Windows/
cp packaging/mac/* dist/ZeroWait-Mac/
# Company settings, such as the password page. This file is not in the repository.
if [ -f packaging/config.json ]; then cp packaging/config.json dist/ZeroWait-Windows/; cp packaging/config.json dist/ZeroWait-Mac/; fi
rm -r dist/tmp
(cd dist && zip -qr ZeroWait-Windows.zip ZeroWait-Windows && zip -qr ZeroWait-Mac.zip ZeroWait-Mac)
ls -lh dist/*.zip
