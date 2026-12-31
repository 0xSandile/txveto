#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -x dist/cli/index.js && -s dist/index.d.ts ]] || { echo "Build the distribution first" >&2; exit 1; }
tsc="$PWD/node_modules/.bin/tsc"
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
archive=$(npm pack --ignore-scripts --silent --pack-destination "$temp")
minimum=$(node -p 'require("./package.json").peerDependencies.viem.match(/>=([0-9.]+)/)[1]')
current=$(node -p 'require("viem/package.json").version')
for version in "$minimum" "$current"; do
  [[ -d "$temp/$version" ]] && continue
  echo "Checking packed consumer with viem $version"
  mkdir "$temp/$version"
  cp integration/consumer.mjs integration/consumer.mts "$temp/$version/"
  (
    cd "$temp/$version"
    echo '{"private":true}' > package.json
    npm install --ignore-scripts --no-fund --no-audit "$temp/$archive" "viem@$version"
    node consumer.mjs
    "$tsc" --noEmit --strict --exactOptionalPropertyTypes --target es2022 --module nodenext --skipLibCheck consumer.mts
  )
done
