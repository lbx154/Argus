#!/usr/bin/env bash
# Install offline in Node-only Linux. Run that installation on the host, where the real
# sandbox is available, with test/fixtures/fake-codex.mjs as the only backend.
set -euo pipefail
core=$(cd "$(dirname "$0")/.." && pwd)
pack=$(mktemp -d)
trap 'rm -rf "$pack"' EXIT
(cd "$core" && npm pack --loglevel warn --pack-destination "$pack")
mkdir "$pack/installed" "$pack/work"
docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$pack:/pack:ro" -v "$pack/installed:/installed" \
  node:22-slim sh -euc '
    if command -v python3 || command -v python; then echo "this machine has Python" >&2; exit 1; fi
    echo "node $(node -v), no python; $(du -h /pack/*.tgz)"
    npm i -g --prefix /installed --offline /pack/*.tgz
    /installed/bin/argus --version
  '
node "$core/test/fixtures/e2e.mjs" "Write hello.txt that says hello" "$pack/work" "$pack/installed" | tee "$pack/run.log"
grep -q "^The work is done.$" "$pack/run.log"
grep -q "^status: idle$" "$pack/run.log"
