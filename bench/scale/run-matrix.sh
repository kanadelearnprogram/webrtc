#!/bin/sh
set -e
cd "$(dirname "$0")/../.."
run() { echo "=== $(date +%H:%M:%S) $*"; node bench/scale/run-one.mjs "$@"; }
run --workers 1 --mode direct --bundle baseline --reps 3 --name single-pristine
run --workers 1 --mode direct --bundle current --reps 3 --name single-current
run --workers 2 --mode direct --bundle current --reps 3 --name direct-2
run --workers 4 --mode direct --bundle current --reps 3 --name direct-4
run --workers 8 --mode direct --bundle current --reps 3 --name direct-8
run --workers 12 --mode direct --bundle current --reps 3 --name direct-12
run --workers 1 --mode router --bundle current --reps 3 --name router-1
run --workers 2 --mode router --bundle current --reps 3 --name router-2
run --workers 4 --mode router --bundle current --reps 3 --name router-4
run --workers 8 --mode router --bundle current --reps 3 --name router-8
run --workers 12 --mode router --bundle current --reps 3 --name router-12
echo WS_MATRIX_DONE
