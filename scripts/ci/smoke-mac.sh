#!/bin/bash
# Run in a fresh, disposable macOS GUI job with the matching Node architecture.
set -euo pipefail
umask 077
if [[ $# != 3 || ( $3 != arm64 && $3 != x64 ) || ! ${MAC_APP_ZIP_SHA256:-} =~ ^[0-9a-f]{64}$ ]]; then
  echo 'Usage: MAC_APP_VERSION=<version> MAC_APP_ZIP_SHA256=<sha256> bash scripts/ci/smoke-mac.sh <app-zip> <new-result-dir> <arm64|x64>' >&2
  exit 2
fi
here=$(cd -P -- "$(dirname -- "$0")" && pwd)
node_bin=$(type -P node)
# Never pass job credentials, preloads or automation settings to the probe.
exec /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  TMPDIR="${RUNNER_TEMP:-${TMPDIR:-/tmp}}" MAC_APP_ZIP_SHA256="$MAC_APP_ZIP_SHA256" \
  MAC_APP_VERSION="${MAC_APP_VERSION:?}" \
  "$node_bin" "$here/smoke-mac.mjs" "$@"
