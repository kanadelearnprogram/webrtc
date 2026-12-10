mkdir -p bench/verify/results/worker-baseline
for i in 1 2 3; do
  node bench/worker/run.mjs --label verifier-baseline-r$i --warmup 2 --measure 8 --concurrency 64 --seed-rooms 240 --out-dir bench/verify/results/worker-baseline/ 2>&1 | tail -50 > bench/verify/results/worker-baseline/rep$i.log
  echo REP$i:$?
done
ls bench/verify/results/worker-baseline/