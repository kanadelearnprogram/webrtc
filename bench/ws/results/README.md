# bench-ws (task-1) final artifact index

Status: ACCEPTED NEGATIVE RESULT. `src/server/signaling.ts` was reverted to the pristine
baseline by the Lead; no source optimization is present in the tree. All numbers below are
from the preserved raw files.

Canonical baseline (pristine module, 3 reps, median; server and loadgen in separate processes,
2s warmup + 8s measure; 64 ws pairs, offer+answer both directions, window 8, ~946B payload):
- saturation throughput: 230,915 msg/s (reps 236,197 / 230,915 / 214,023)
- server CPU per relayed message: 4.24 us (4.14-4.57)
- saturation delivery latency p50/p90/p99/p999: 4.43 / 5.25 / 6.11 / 7.09 ms
- light-load (8 pairs, window 1) p50/p99: 0.092 / 0.266 ms
- core create->paired p50/p99: 0.14 / 1.14 ms
- peak server RSS 89.5 MB, GC 901 events / 89.6 ms pause over ~39s server lifetime, 0 errors

Bottleneck evidence (V8 CPU profile of loaded server, results/profile-baseline/*.cpuprofile):
writev 36.6% + writevGeneric 2.2% (socket write syscall), idle 29.6%, ws _unmask 7.9%,
message-handler closure 6.6%, ws send 2.8%, utf8Slice 1.1%, GC 0.8%.

Raw-frame fast path (after) was measured (results/after-*.json): CPU 4.08 us/msg (-3.8%) but
throughput 213,823 msg/s (-7.4%, reps overlap, machine shared with other agents) and no p99
improvement; Lead reverted it. This is preserved as evidence that JSON work is only ~25% of
per-message CPU (instrumented.json: parse 0.88us, validate 0.05us, ws forward 2.54us of 3.93us).

Ceiling: baseline is ~95% of the raw ws echo ceiling (~243k msg/s measured by Lead); one-core
per-message floor is ~4.1-4.2us -> ~240k msg/s max. 10x (~2.3M msg/s) is unreachable
single-threaded; it needs multi-core/worker architecture (shared room state), i.e. redesign.
P99<10ms is met at the measured operating points (saturation p99 6.1ms; light-load p99 0.27ms);
at offered load above one-core capacity queueing latency grows without bound.

Files:
- baseline-summary.json / baseline.md / raw-baseline-*.json (x3) / baseline-run.log
- after-summary.json / after.md / raw-after-*.json (x3) / after-run.log
- profile-baseline/ and profile-after/ (.cpuprofile), profile-baseline.txt, profile-after.txt
- instrumented.json (WS_BENCH_STATS phase breakdown, optimized module)
- comparison.md (baseline vs after table + ceiling analysis)
- harness: ../server.ts, ../loadgen.ts, ../run-bench.mjs, ../top-self.mjs, ../make-summary.mjs, ../build/
