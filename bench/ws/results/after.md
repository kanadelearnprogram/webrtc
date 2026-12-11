# WS signaling benchmark: after

Generated 2026-12-10T16:26:47.945Z | Node v26.10.0 | 12 cores | darwin/arm64

Config: 64 ws pairs (offer+answer both directions), window=8, warmup 2000ms, measure 8000ms; light phase 8 pairs window=1 for 2000ms; payload ~946B; server and loadgen in separate processes; 3 reps, median reported.

| metric | median | per-rep |
| --- | ---: | --- |
| saturation throughput (msg/s) | 213823 | 209744, 213823, 227923 |
| server CPU per message (us) | 4.08 | 4.34, 3.90, 4.08 |
| saturation delivery p50 (ms) | 4.719 | 4.719, 4.782, 4.459 |
| saturation delivery p90 (ms) | 6.126 | 6.126, 6.171, 5.469 |
| saturation delivery p99 (ms) | 6.926 | 8.187, 6.926, 6.618 |
| saturation delivery p999 (ms) | 7.556 | 10.510, 7.556, 7.382 |
| light-load p50 (ms) | 0.119 | 0.115, 0.119, 0.120 |
| light-load p99 (ms) | 0.221 | 0.354, 0.221, 0.205 |
| create->paired p50 (ms) | 0.160 | 0.161, 0.140, 0.160 |
| create->paired p99 (ms) | 1.224 | 1.809, 1.168, 1.224 |
| peak server RSS (MB) | 90.2 | 90.2, 84.6, 94.5 |
| GC events (whole run) | 808 | 752, 813, 808 |
| GC pause total (ms) | 81.03 | 83.73, 66.37, 81.03 |
| errors | 0 | |

Raw per-rep JSON: `raw-after-*.json`
