#!/usr/bin/env bash
# Type-check compat/firebase-10/consumer.ts against the packed package and
# firebase@10.0.0, the floor of the declared peer range, with skipLibCheck
# off. Installs into a temporary directory, so the repo's own dependencies
# (firebase 12) cannot leak into module resolution.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

pnpm --dir "$root" build
pnpm --dir "$root" pack --pack-destination "$work" >/dev/null
mv "$work"/hvakr-firestate-*.tgz "$work/firestate.tgz"
cp "$here/package.json" "$here/tsconfig.json" "$here/consumer.ts" "$work/"

cd "$work"
pnpm install --ignore-workspace --no-frozen-lockfile --silent
node -e "console.log('firebase', require('./node_modules/firebase/package.json').version)"
"$root/node_modules/.bin/tsc" -p "$work"
echo "Consumer type-check against firebase@10.0.0 passed."
