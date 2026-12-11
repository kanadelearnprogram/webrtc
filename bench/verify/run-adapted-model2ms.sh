set -e
for v in baseline after; do
  sed -i '' "s|'../../../../../drizzle/0000_web_rtc_rooms.sql'|'../../../../drizzle/0000_web_rtc_rooms.sql'|" bench/verify/snapshots/wa-$v/db.mjs
done
cp .bench-build/after-http-signaling.mjs bench/verify/snapshots/wa-after/handler.mjs
mkdir -p bench/verify/results/adapted-model2ms-baseline bench/verify/results/adapted-model2ms-after
node bench/verify/snapshots/wa-baseline/run.mjs --label verifier-baseline-model2ms --warmup 2 --measure 8 --concurrency 64 --seed-rooms 240 --model-latency 2 --out-dir bench/verify/results/adapted-model2ms-baseline/ > bench/verify/results/adapted-model2ms-baseline/run.log 2>&1
echo BASELINE_DONE
node bench/verify/snapshots/wa-after/run.mjs --label verifier-after-model2ms --warmup 2 --measure 8 --concurrency 64 --seed-rooms 240 --model-latency 2 --out-dir bench/verify/results/adapted-model2ms-after/ > bench/verify/results/adapted-model2ms-after/run.log 2>&1
echo AFTER_DONE