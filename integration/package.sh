#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
archive=$(npm pack --ignore-scripts --silent --pack-destination "$temp")
minimum=$(node -p 'require("./package.json").peerDependencies.viem.match(/>=([0-9.]+)/)[1]')
current=$(node -p 'require("viem/package.json").version')
for version in "$minimum" "$current"; do
  echo "Checking packed consumer with viem $version"
  mkdir "$temp/$version"
  cp integration/consumer.mjs "$temp/$version/"
  (
    cd "$temp/$version"
    echo '{"private":true}' > package.json
    npm install --ignore-scripts --no-fund --no-audit "$temp/$archive" "viem@$version"
    node consumer.mjs
  )
done
