#!/bin/sh
# r3 measurement matrix: 8 workers behind 1/2/4 router replicas.
set -e
cd "$(dirname "$0")/../.."
for routers in 1 2 4; do
  echo "=== $(date +%H:%M:%S) routers=$routers workers=8"
  node bench/scale/run-one.mjs --workers 8 --mode router --routers "$routers" --reps 3 --name "r3-router-r$routers-w8"
done
echo R3_MATRIX_DONE
