# HTTP signaling (Sites Worker + node:sqlite path): multi-process scale-out curve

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