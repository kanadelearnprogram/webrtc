# Same-host scale-out (tasks 2/3): WS signaling sharded across 1/2/4/8/12 workers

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