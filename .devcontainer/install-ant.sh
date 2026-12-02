#!/usr/bin/env bash
# Installs the Anthropic CLI (`ant`), used for `ant auth login`.
set -euo pipefail

VERSION=2.15.0
case "$(uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) echo "install-ant: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "https://github.com/anthropics/anthropic-cli/releases/download/v${VERSION}/ant_${VERSION}_linux_${ARCH}.tar.gz" \
  | tar xz -C "$tmp" ant
sudo install -m 0755 "$tmp/ant" /usr/local/bin/ant
ant --version
