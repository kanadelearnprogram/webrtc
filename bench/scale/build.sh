#!/bin/sh
# Bundle the benchmark servers. Baselines are pristine copies of HEAD modules
# (bench/scale/baseline/*.ts), captured before any edits to src/.
set -e
B=bench/scale/build
mkdir -p "$B"
./node_modules/.bin/esbuild bench/scale/worker-current.ts --bundle --format=esm --platform=node --external:ws --outfile="$B/worker-current.mjs" --log-level=warning
./node_modules/.bin/esbuild bench/scale/worker-baseline.ts --bundle --format=esm --platform=node --external:ws --outfile="$B/worker-baseline.mjs" --log-level=warning
./node_modules/.bin/esbuild bench/scale/baseline/http-signaling.ts --bundle --format=esm --platform=node --outfile="$B/http-signaling-head.mjs" --log-level=warning
echo BUILT
