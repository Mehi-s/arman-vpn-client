#!/usr/bin/env bash
# Local build of the webOS .ipk; the same steps as .github/workflows/webos.yml.
# Needs go (1.27+), node/npm (>= 20) and ares-package (@webos-tools/cli) on
# PATH, and a git checkout of the repository (core/ next to webos/).
set -euo pipefail

webos="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$webos/.." && pwd)"

version="$(tr -d ' \r\n' < "$webos/service/VERSION")"
app_version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$webos/app/appinfo.json" | head -n 1)"
[ -n "$version" ] || { echo "webos/service/VERSION is empty" >&2; exit 1; }
[ "$version" = "$app_version" ] || { echo "webos/service/VERSION ($version) does not match webos/app/appinfo.json ($app_version)" >&2; exit 1; }

echo "== core $version (armv7, arm64)"
mkdir -p "$webos/service/bin"
ldflags="-s -w -X github.com/armanlife/arman-vpn-client/core/internal/version.Current=$version"
(cd "$root/core" && CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -trimpath -ldflags "$ldflags" \
  -o "$webos/service/bin/arman-vpn-core-linux-armv7" ./cmd/arman-vpn-core)
(cd "$root/core" && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "$ldflags" \
  -o "$webos/service/bin/arman-vpn-core-linux-arm64" ./cmd/arman-vpn-core)

echo "== service dependencies"
(cd "$webos/service" && npm install --omit=dev --no-audit --no-fund)

echo "== package"
rm -rf "$webos/dist"
(cd "$webos" && ares-package app service -o dist)
ls -l "$webos/dist"
