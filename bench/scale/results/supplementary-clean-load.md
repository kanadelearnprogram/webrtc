# Supplementary clean-load points + GC validation (post-matrix, 1 rep, 3 s measure)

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