# WS signaling benchmark: baseline

Generated 2026-12-10T16:25:13.072Z | Node v26.10.0 | 12 cores | darwin/arm64

Config: 64 ws pairs (offer+answer both directions), window=8, warmup 2000ms, measure 8000ms; light phase 8 pairs window=1 for 2000ms; payload ~946B; server and loadgen in separate processes; 3 reps, median reported.

| metric | median | per-rep |
| --- | ---: | --- |
| saturation throughput (msg/s) | 230915 | 236197, 230915, 214023 |
| server CPU per message (us) | 4.24 | 4.24, 4.14, 4.57 |
| saturation delivery p50 (ms) | 4.434 | 4.346, 4.434, 4.784 |
| saturation delivery p90 (ms) | 5.250 | 5.009, 5.250, 5.610 |
| saturation delivery p99 (ms) | 6.109 | 5.739, 6.109, 6.870 |
| saturation delivery p999 (ms) | 7.091 | 6.553, 7.091, 8.425 |
| light-load p50 (ms) | 0.092 | 0.092, 0.113, 0.089 |
| light-load p99 (ms) | 0.266 | 0.266, 0.241, 0.273 |
| create->paired p50 (ms) | 0.140 | 0.160, 0.113, 0.140 |
| create->paired p99 (ms) | 1.136 | 1.777, 1.096, 1.136 |
| peak server RSS (MB) | 89.5 | 94.9, 89.5, 87.4 |
| GC events (whole run) | 901 | 937, 901, 870 |
| GC pause total (ms) | 89.61 | 94.86, 89.44, 89.61 |
| errors | 0 | |

Raw per-rep JSON: `raw-baseline-*.json`
