set -e
mkdir -p bench/verify/results/adapted-worker-baseline bench/verify/results/adapted-worker-after
for v in baseline after; do
  for i in 1 2 3; do
    node bench/verify/snapshots/wa-$v/run.mjs --label verifier-$v-r$i --warmup 2 --measure 8 --concurrency 64 --seed-rooms 240 --out-dir bench/verify/results/adapted-worker-$v/ 2>&1 | tail -25 > bench/verify/results/adapted-worker-$v/r$i.log
    echo "$v r$i exit:$?"
  done
done
echo ADAPTED_DONE