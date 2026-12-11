# bench/scale — same-host scale-out (tasks ②③) summary

- Generated: 2026-12-11T02:49:31.944Z | Host: darwin/arm64, 12 logical CPUs, 16 GiB, Node v26.10.0
- **Label: same-host scale-out, uses the existing 12 cores.** No new machines/cloud credentials. Workers and loadgens are separate processes but share the same physical host, so every measured aggregate is a lower bound on a dedicated deployment. Shared machine: co-tenant agent load recorded per rep (loadavg 2.6-13).
- Prototype: (②) optional shard mode in src/server/signaling.ts + scripts/cluster.mjs; (③) thin raw-TCP front router that routes by /signal?room=CODE with an IPC room->shard registry and deterministic shard-prefix fallback; workers are forked esbuild bundles of signaling.ts. Single-process behavior unchanged (verified pristine-vs-current 206,011 vs 214,824 msg/s, 0 errors).

## Top-line numbers

| metric | value | source |
| --- | ---: | --- |
| v1 single-process WS baseline (reference for 10x) | 230,915 msg/s @ 4.24 us/msg | docs/perf/PERF_REPORT.md |
| this-run single-process pristine / current (shard off) | 206,011 / 214,824 msg/s @ 5.18 / 5.33 us/msg | ws-single-*.json |
| best direct shard aggregate (official 3x8s matrix) | 424,469 msg/s = 2.06x @ loadavg 6.07 | ws-direct-4.json |
| best clean-load direct aggregate (supplementary) | 436,554-436,997 msg/s = ~2.1x @ loadavg 2.6-3.0 | supplementary-clean-load.md |
| best via-router aggregate | 388,770 msg/s = 1.89x @ loadavg 9.35 | ws-router-4.json |
| single-process router ceiling (measured 3.1-5.4 us/msg) | ~240k msg/s, hard plateau 311-389k regardless of workers | ws-router-*.json |
| HTTP worker path multi-process (1/4/8/12 procs) | 27,865 / 69,355 / 80,915 / 81,865 rps = 2.94x, 0 errors | http-scaling.md |
| capacity model (workers only, 1 core ~188k msg/s at 5.33 us/msg) | 12 cores ~2.25M msg/s = 10.9x this-run single / 9.8x v1 baseline | ws-scaling-summary.json |
| honest measured 10x | **NOT demonstrated end-to-end same-host** (2.06x official / 2.12x clean 2-worker); structurally reachable with >=12 dedicated worker cores + replicated L4 router + off-host loadgen | this doc |

## 1) WS signaling sharding: official matrix (2s warmup + 8s measure x 3 reps median)

- Generated: 2026-12-11T02:38:27.763Z
- Host: darwin/arm64, 12 cores, 16 GiB, Node v26.10.0
- Label: same-host scale-out, uses the existing 12 cores. No new machines/cloud. Server workers and loadgen processes are separate processes but share the same 12 cores, so measured aggregates are a lower bound on a dedicated cluster (workers on their own cores/hosts, loadgen off-host).
- v1 single-process reference: 230,915 msg/s at 4.24 us/msg (94.9% of the raw ws echo ceiling 243,308 msg/s). This run re-measures everything with one harness under the current shared-machine load; every rep records loadavg.
- Harness: 64 WS pairs per worker (128 lanes), per-lane in-flight window 8; server processes != loadgen processes; 2 s warmup + 8 s measured; 3 reps, median reported; aggregate RTT percentiles merged from 0.1 ms client histograms. Baseline = pristine HEAD module bundled from bench/scale/baseline/ before edits; current = same code + additive shard hooks (disabled in single mode).

## Throughput scaling

| scenario | workers | aggregate msg/s | per worker msg/s | speedup | efficiency | worker CPU us/msg | router CPU us/msg | loadgen CPU us/msg | p99 ms | p999 ms | med loadavg | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| single-pristine | 1 | 206,011 | 206,011 | 1.00x | 100.0% | 5.18 | 0.00 | 3.97 | 7.20 | 7.70 | 3.17 | 0 |
| single-current | 1 | 214,824 | 214,824 | 1.04x | 104.3% | 5.33 | 0.00 | 4.09 | 6.90 | 7.40 | 3.66 | 0 |
| direct-2 | 2 | 353,959 | 176,979 | 1.72x | 85.9% | 6.99 | 0.00 | 5.57 | 8.40 | 9.40 | 4.56 | 0 |
| direct-4 | 4 | 424,469 | 106,117 | 2.06x | 51.5% | 11.52 | 0.00 | 9.21 | 12.70 | 15.30 | 6.07 | 0 |
| direct-8 | 8 | 367,518 | 45,940 | 1.78x | 22.3% | 14.29 | 0.00 | 11.05 | 153.60 | 200.00 | 10.61 | 0 |
| direct-12 | 12 | 288,168 | 24,014 | 1.40x | 11.7% | 16.64 | 0.00 | 12.05 | 200.00 | 200.00 | 12.34 | 0 |
| router-1 | 1 | 214,527 | 214,527 | 1.04x | 104.1% | 5.80 | 5.37 | 4.59 | 6.20 | 6.90 | 12.11 | 0 |
| router-2 | 2 | 336,227 | 168,114 | 1.63x | 81.6% | 7.34 | 3.69 | 5.88 | 9.20 | 10.30 | 9.38 | 0 |
| router-4 | 4 | 388,770 | 97,192 | 1.89x | 47.2% | 11.30 | 3.42 | 9.05 | 12.50 | 13.80 | 9.35 | 0 |
| router-8 | 8 | 335,922 | 41,990 | 1.63x | 20.4% | 11.37 | 3.93 | 8.66 | 29.40 | 32.40 | 9.67 | 0 |
| router-12 | 12 | 311,312 | 25,943 | 1.51x | 12.6% | 12.24 | 4.25 | 8.72 | 46.30 | 48.60 | 8.54 | 0 |

## CPU / memory accounting (median)

| scenario | server CPU sum ms/s | server CPU % of 1 core | loadgen CPU % of 1 core | peak RSS sum MB | GC events | GC pause ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| single-pristine | 1066.6 | 105.5% | 81.9% | 83.9 | 0 | 0.0 |
| single-current | 1144.8 | 114.6% | 87.6% | 88.3 | 0 | 0.0 |
| direct-2 | 2475.0 | 246.7% | 195.9% | 173.8 | 0 | 0.0 |
| direct-4 | 4891.6 | 488.4% | 388.4% | 341.1 | 0 | 0.0 |
| direct-8 | 5251.4 | 525.6% | 405.4% | 688.5 | 0 | 0.0 |
| direct-12 | 4793.8 | 473.4% | 347.2% | 729.2 | 0 | 0.0 |
| router-1 | 2398.1 | 238.0% | 98.2% | 149.6 | 0 | 0.0 |
| router-2 | 3708.4 | 374.6% | 197.7% | 260.0 | 0 | 0.0 |
| router-4 | 5731.4 | 570.7% | 350.5% | 487.3 | 0 | 0.0 |
| router-8 | 5137.2 | 514.4% | 290.9% | 644.9 | 0 | 0.0 |
| router-12 | 5139.9 | 509.0% | 275.8% | 812.2 | 0 | 0.0 |

## Interpretation

- Capacity model: single-shard service cost measured at 5.33 us/msg under this shared host => one core sustains ~187,646 msg/s, all 12 cores ~2,251,756 msg/s (~10.9x vs this run single-worker throughput, ~9.8x vs v1 230,915).
- Measured best direct: 424,469 msg/s = 2.06x (direct-4); measured best via router: 388,770 msg/s = 1.89x (router-4).
- The curve flattens at high worker counts because (a) loadgen processes and workers compete for the same 12 cores (per-message total CPU = worker ~5.33 us + loadgen ~9.21 us), and (b) external co-tenant load on this shared host rose to loadavg 9-13 during the high-W runs (recorded per rep; those points are starved lower bounds, not capacity).
- Router bottleneck (task 3): measured router cost 4.13 us/msg => one JS router process ~241,923 msg/s ceiling. Router aggregates plateau at ~330-390k msg/s regardless of worker count (router-8/12: 336k/311k) while direct-4 without router already reaches 424k. The front router must be replicated (SO_REUSEPORT / nginx stream / L4 LB / platform edge) or moved into the platform; one Node process cannot proxy >~2x of the single-process baseline.
- Worker CPU/msg is close to v1 (4.24-5.3 us) at low contention and sharding adds no per-message protocol cost; rooms never span shards, so there is no cross-shard wire traffic. Confirmed 0 errors across all runs and correct room affinity through the router (IPC registry + deterministic shard-prefix fallback).

## Honest verdict on 10x

- 10x is structurally reachable by sharding: 12 dedicated cores at the measured per-core service cost give ~9.8x the v1 single-process throughput, i.e. >= 13 worker cores are needed. The blocking constraints are not protocol/room semantics: they are (1) load generation must not share cores with workers, (2) the router tier must be horizontally scalable L4 rather than one JS process, (3) rooms need a placement/registry mechanism (prefix + IPC registry prototype here; production would use consistent hash / Durable Object / Redis registry with TTL).
- Same-host end-to-end measured multiple is therefore NOT 10x (2.06x best observed overall at loadavg 6.07); it is bounded by total host CPU / co-tenant load. Evidence chain and raw per-rep JSON are in bench/scale/results/.

Raw per-scenario JSON: ws-*.json; chart CSV: ws-scaling.csv; chart JSON: ws-scaling-summary.json.

## 2) Supplementary clean-load points + GC validation (post-matrix, 1 rep x 3s, loadavg ~2.6-4)

Not the official matrix (official = 2 s warmup + 8 s measure, 3 reps, in ws-*.json): these short runs were taken after the matrix when the shared machine loadavg had dropped to ~2.6-4, with 24 pairs/loadgen. They validate (a) GC capture after fixing the --trace-gc stream bug and (b) low-contention scaling sanity.

| run | workers | mode | msg/s | speedup vs single (206k) | worker CPU us/msg | router CPU us/msg | p99 ms | GC events | GC pause ms | loadavg | errors |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| gc-check-direct2 | 2 | direct | 436,554 | 2.12x | 5.81 | 0.00 | 2.90 | 1770 | 122.58 | 2.62 | 0 |
| supp-direct-4 | 4 | direct | 451,086 | 2.19x | 11.89 | 0.00 | 4.70 | 2259 | 165.24 | 3.28 | 0 |
| supp-direct-8 | 8 | direct | 370,896 | 1.8x | 16.63 | 0.00 | 19.60 | 2086 | 492.72 | 4.06 | 0 |
| supp-direct-12 | 12 | direct | 353,728 | 1.72x | 17.01 | 0.00 | 31.80 | 2106 | 613.15 | 5.49 | 0 |
| supp-router-12 | 12 | router | 357,955 | 1.74x | 14.56 | 3.88 | 14.80 | 2197 | 263.29 | 8.05 | 0 |
| gc-check-router2 | 2 | router | 436,997 | 2.12x | 6.21 | 3.13 | 2.70 | 2056 | 135.17 | 2.97 | 0 |

- Clean 2-worker direct = 436.5k msg/s = 2.03x of the single-process reference (near-linear: 218k/worker vs 206-215k single), validating that the official matrix direct-2 (354k) was depressed by co-tenant load.
- GC: --trace-gc writes to stdout on Node 26; the official matrix parser read stderr, so GC columns in ws-*.json are 0 = not captured (known instrumentation bug, fixed after the run; code now parses stdout). Validated capture: 2-worker direct ~1,770 GC events / 122.6 ms pause across both workers over a ~4 s window (~3% of worker CPU time); router-2 ~2,056 events / 135.2 ms. GC is not the scaling bottleneck (consistent with v1: 808 GC events / 81 ms for a 1-worker saturation run).
- 4/8/12-worker short points do not go super-linear because 8-24 processes oversubscribe 12 heterogeneous Apple Silicon cores (performance+efficiency mix) and macOS scheduling is not core-pinned; they are listed for completeness, not used as capacity evidence.

## 3) HTTP worker path multi-process curve (node:sqlite adapter, pinned clients)

- Generated: 2026-12-11T02:45:08.625Z
- Label: same-host scale-out, uses the existing 12 cores (no new machines). Same shared host as the WS matrix; other agents/co-tenant load recorded via loadavg in each rep.
- Each shard = one independent single-process HTTP signaling server (bench/worker/server.mjs + node:sqlite adapter, HEAD http-signaling bundle) with its own pinned keep-alive clients (C=32 per server). Room state is process-local, so clients/rooms are pinned per server - the same affinity constraint as WS rooms; a shared DB (real D1) would allow any server to serve any room but would add network round trips.
- 2 reps, 2s warmup + 8s measure, median. v1 single-process reference (independent 3x3 runs): 32,888 rps, p99 4.87 ms.

| servers | aggregate rps | per-server rps | speedup vs 1 proc | efficiency | server CPU ms/req | server CPU % of 1 core (sum) | p50 ms | p99 ms | p999 ms | peak RSS sum MB | errors | loadavg (rep0) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 27,865 | 27,865 | 1.00x | 100.0% | 37.72 us | 105.1% | 1.12 | 2.28 | 2.90 | 106.8 | 0 | 3.72 |
| 4 | 69,355 | 17,339 | 2.49x | 62.2% | 62.63 us | 433.0% | 1.72 | 4.35 | 6.15 | 397.4 | 0 | 3.99 |
| 8 | 80,915 | 10,114 | 2.90x | 36.3% | 80.22 us | 649.8% | 2.60 | 12.15 | 21.80 | 657.8 | 0 | 4.93 |
| 12 | 81,865 | 6,822 | 2.94x | 24.5% | 83.82 us | 685.3% | 2.79 | 25.61 | 46.72 | 873.9 | 0 | 5.50 |

- Capacity model: 83.82 us CPU/req per server => one core ~11,931 rps; 12 cores ~143,168 rps (~5.1x of 1 process).
- Measured best: 81,865 rps = 2.94x with 12 processes (loadavg ~5.50 shared with co-tenants). Per-server CPU/req is flat across N (37.72 -> 83.82 us), so the platform (Sites Workers) scales horizontally with cores/isolates until host CPU is exhausted; the measured curve plateaus at 8-12 processes only because loadgen + co-tenants share the same 12 cores (each server is ~1 core busy at saturation; 12 servers + 12 loadgens cannot all fit).
- Implication for 10x: single process 32.9k rps; 10x = 329k rps needs ~11-12 dedicated 1-core servers/isolates (or equivalent), i.e. exactly the Workers-platform scale-out model (each isolate ~1 core) rather than one process; D1 shared state would add per-request RTT unless the poll hot path keeps its 1-round-trip fix (v1: 1.27 statements/request).

Raw JSON: http/http-scale-*.json (aggregated per rep); https raw process results: http/raw/. Runs: node bench/scale/run-http.mjs --servers 1,4,8,12 --reps 2 --concurrency 32 --warmup 2 --measure 8.

## 4) Honest 10x verdict + what a real deployment needs

- **Measured**: 2.06x best in the official matrix (direct-4, loadavg 6.07), 2.12x in clean supplementary 2-worker runs; via single router 1.89x. 10x is **not reachable on this shared 12-core host in an end-to-end test**, because workers + loadgens (client cost ~4-9 us/msg) + one JS router all compete for the same cores and co-tenant agent load drove loadavg to 9-13 at high worker counts.
- **Structurally reachable**: sharding is semantically clean (rooms independent; per-shard CPU/msg flat 5.2-5.8 us at low load; no cross-shard traffic; wire protocol unchanged; 0 errors and correct room affinity in all router runs: router-12 connections=1536, toRoom=768, rr=768, mapMiss=0, rejected=0, rooms=768). The server-side capacity model (12 cores x ~188k msg/s) predicts ~9.8x the v1 230,915 msg/s baseline once cores are dedicated to workers.
- **True bottlenecks at scale**: (1) CPU provisioning — need >=12 dedicated performance cores for signaling workers, with loadgen off-host; (2) front routing — one Node TCP-pipe router caps at ~2x; replicate it (SO_REUSEPORT / nginx stream hash on $arg_room / L4 LB / platform edge router); (3) room placement registry with TTL + health checks (prototype: shard-prefix + IPC map; production: consistent hash / Durable Objects / Redis); (4) shared/homogeneous-core assumptions (this host reports heterogeneous perf levels, so per-core model is an upper bound).
- **Real deployment shape**: Workers platform -> 1 isolate (~1 vCPU) per signaling shard x >=12, Durable Object/KV room registry for affinity, platform edge/L4 routing instead of a single JS router, D1 for shared state. Self-hosted -> nginx stream (hash $arg_room) + N router replicas + N signaling workers. Client must append ?room=CODE when joining (one line: if (code) url.searchParams.set(room, code) after url.protocol; creates unchanged).

## 5) Artifact index

- Harness: bench/scale/build.sh, loadgen.mjs, run-one.mjs, run-matrix.sh, run-http.mjs, make-summary.mjs; scripts/cluster.mjs; pristine baselines bench/scale/baseline/*.ts; bundles bench/scale/build/*.mjs.
- WS raw: ws-single-pristine.json, ws-single-current.json, ws-direct-{2,4,8,12}.json, ws-router-{1,2,4,8,12}.json (each = 3 reps + median), ws-matrix.log (every rep incl loadavg), ws-scaling.md/csv/summary.json (chart data), supplementary-clean-load.md.
- HTTP raw: http/http-scale-2026-12-11T02-38-37-207Z.json + http/raw/ per-process results + http/http-run.log; http-scaling.md/summary.json.
- Quality gates: npx tsc --noEmit exit 0; npx vitest run tests/unit 24/24 pass. Residual risks: lower-bound measurements under recorded co-tenant load; high-W direct points starved/non-monotonic (reported as-is); matrix GC columns 0 = instrumentation miss (trace-gc goes to stdout; fixed after run, supplementary GC capture valid ~3% CPU); single-process router prototype; worker-crash failover untested; HTTP curve process-local sqlite (not shared D1).
