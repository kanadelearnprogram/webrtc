# Worker HTTP signaling (D1-style) benchmark — baseline vs after

Conditions (identical for both phases): Node v26.10.0, 12 logical cpus, 16GB Mac, shared machine (other agents benchmark concurrently; loadavg noted per run). Server = separate child process (real node:http -> Request -> handleHttpSignal, node:sqlite DatabaseSync implementing the drizzle migration). Load generator = main process, keep-alive Agent, closed-loop C=64, distinct seed rooms 240. Warmup 2s, measurement 8s, 3 reps per phase, medians reported. Endpoints exercised: create/join/poll/relay/leave; traffic mix measured server-side (post-warmup): poll 68%, relay 22%, join 5%, create 3%, leave 1% (weighted toward polling design, peers poll every ~700ms).

NOTE ON MACHINE NOISE: baseline reps 1-3 ran while the host was under heavier external load than the tail of the after phase (see per-run loadavg + achieved RPS). Statement counts, SQL exec time, modeled-RTT percentiles and CPU/req are the least noise-sensitive comparisons; absolute RPS is reported raw and should be read with that caveat.

## Baseline (median of 3 reps) vs After (median of 3 reps)
| metric | baseline | after | delta |
|---|---|---|---|
| achieved RPS (closed-loop C=64, client-observed) | 21214.500 | 22845.100 | 7.7% |
| server CPU ms/request | 0.049 | 0.045 | -8.5% |
| SQL statements/request | 1.970 | 1.270 | -35.5% |
| SQL round-trips/request | 1.970 | 1.270 | -35.5% |
| SQL exec ms/request (db engine only) | 0.006 | 0.005 | -15.0% |
| peak RSS MB | 108.340 | 108.380 | 0.0% |
| errors (all expected statuses, 0 unexpected) | 0.000 | 0.000 |  |
| overall latency p50 ms | 2.803 | 2.556 | -8.8% |
| overall latency p90 ms | 4.297 | 4.001 | -6.9% |
| overall latency p99 ms | 6.310 | 5.432 | -13.9% |
| overall latency p999 ms | 8.156 | 6.530 | -19.9% |

## Per-endpoint latency, median of 3 reps (ms)
| endpoint | base p50 | after p50 | base p90 | after p90 | base p99 | after p99 | base p999 | after p999 |
|---|---|---|---|---|---|---|---|---|
| create | 2.807 | 2.571 | 4.341 | 4.033 | 6.415 | 5.441 | 8.342 | 6.398 |
| join | 2.800 | 2.546 | 4.267 | 3.976 | 6.366 | 5.435 | 8.467 | 6.622 |
| poll | 2.803 | 2.554 | 4.294 | 4.001 | 6.309 | 5.427 | 8.160 | 6.496 |
| relay | 2.806 | 2.564 | 4.299 | 4.007 | 6.299 | 5.445 | 8.153 | 6.524 |
| leave | 2.772 | 2.561 | 4.410 | 3.984 | 6.228 | 5.464 | 8.342 | 6.683 |

## MODELED D1 round-trip latency scenario (+2 ms per SQL statement round-trip; NOT measured, explicitly modeled)
In the deployed Sites Worker, every D1 statement is a remote round-trip. The adapter was instrumented to await 2 ms before every statement execution (same harness, same traffic mix).

| metric | baseline +2ms | after +2ms | delta |
|---|---|---|---|
| statements/request | 1.969 | 1.270 | -35.5% |
| achieved RPS | 9610.700 | 15095.500 | 57.1% |
| overall p50 ms | 6.631 | 4.026 | -39.3% |
| overall p99 ms | 9.834 | 7.724 | -21.5% |
| overall p999 ms | 11.268 | 9.028 | -19.9% |
| poll p99 ms | 9.842 | 6.025 | -38.8% |
| relay p99 ms (unchanged path: 2 statements) | 9.879 | 8.451 | -14.5% |

Interpretation: poll is ~68% of requests and went 2 statements -> 1, so the modeled per-request round-trip budget drops by ~0.7 statements/request; at 2 ms/statement that is ~1.4 ms off the average round-trip budget and it shows up in p50/p99. Relay path is deliberately untouched (still room SELECT + INSERT = 2 statements).

## GC (from node --trace-gc)
- baseline reps 1-3: 0/0ms/s, 0/0ms/s, 0/0ms/s (harness stdout capture bug: --trace-gc writes to stdout and was not collected for the first reps; baseline modeled run: 192 events, 28.43 ms/s)
- after reps 1-3: 798/36.4ms/s, 792/38ms/s, 907/36.77ms/s
- after modeled: 264 events, 30.22 ms/s

## Bottleneck evidence — baseline V8 CPU profile (server process under load, 5250 samples)
| # | function | script:line | self % |
|---|---|---|---|
| 1 | prepare | db.mjs:30 | 24.8% |
| 2 | (idle) | vm):0 | 9.09% |
| 3 | writev | vm):0 | 8.19% |
| 4 | (anonymous) | db.mjs:36 | 5.03% |
| 5 | (program) | vm):0 | 4.65% |
| 6 | (anonymous) | db.mjs:34 | 4.27% |
| 7 | (garbage collector) | vm):0 | 3.35% |
| 8 | jobPromise | util:873 | 2.67% |
| 9 | tokenHash | baseline-http-signaling.mjs:57 | 1.98% |
| 10 | (anonymous) | db.mjs:35 | 1.81% |

Key finding: the dominant self-time bucket is SQL statement prepare+execute in the adapter (node:sqlite compile per prepare), plus socket writev; phase instrumentation (adapter wrapper) shows 1.970 statements/request baseline. Poll = room SELECT + signals SELECT (2 round-trips); relay/leave/create = 2; join = 1. So latency is SQL-round-trip bound, not JSON/body bound.

## Fix (src/server/http-signaling.ts, commit-in-worktree hash c056375dbed9f212810c6e8d71a946a73bf4528c)
- GET /signals (poll, ~68% of traffic): replaced "room SELECT then signals SELECT" (2 statements/2 round-trips) with ONE statement: webrtc_rooms LEFT JOIN webrtc_signals where recipient is derived in SQL from sender_hash (CASE WHEN r.sender_hash = ? THEN 0 ELSE 1 END) and cursor/expiry/authorization all in WHERE. Returns identical SignalInbox JSON (paired/closed/messages); 404 precedence preserved for malformed cursors by resolving the room in the same query before returning 400. Statements/request 1.97 -> 1.27 (-35.6%), measured; poll request itself drops 2 -> 1 statement.
- Not changed: create (expiry cleanup DELETE + INSERT), join UPDATE, leave (room SELECT + UPDATE), relay (room SELECT + INSERT). Error codes/auth/TTL/MAX_SIGNALS/128KiB cap/status codes untouched.
- Body read (readRelay streaming TextDecoder) was NOT changed: profile shows no meaningful self time there (JSON parse/body read did not surface in top-10), so no benchmark justification within the timebox.

## Semantic equivalence evidence
- Differential harness bench/worker/semantics.mjs replays a 36-step scripted scenario (create/join/join-conflict/auth 401/404/415/400/405, invalid+oversized JSON, direction validation, cursor pagination incl. invalid cursor precedence, leave, closed-room behavior) against baseline bundle and after bundle over the same SQLite DB; all 36 steps identical status + body + Cache-Control (0 diffs).
- Error codes observed unchanged: room-not-found(404), room-full(409), invalid-message(400/415), unauthorized(401), signaling-unavailable(409/503), invalid-message(405).

## Artifacts
- raw JSON: bench/worker/results/baseline-rep{1,2,3}.json, after-rep{1,2,3}.json, baseline-model2ms-model2ms.json, after-model2ms-model2ms.json, baseline-profile.json, baseline-profile-top.json
- CPU profile: bench/worker/profiles/baseline/server.cpuprofile (+ top-10 parsed in results/baseline-profile-top.json)
- harness: bench/worker/{db,server,run,semantics,profile,aggregate,summary}.mjs; build: node_modules/.bin/esbuild src/server/http-signaling.ts --bundle --format=esm --platform=node --outfile=.bench-build/<phase>-http-signaling.mjs; run: BENCH_SIGNALING_BUNDLE=<bundle> node bench/worker/run.mjs --label X --warmup 2 --measure 8 --concurrency 64 --seed-rooms 240

## Residual risks / limits
- Shared machine: absolute RPS/latency reps drift with co-located agent benchmarks; statements/request and modeled-RTT deltas are the trustworthy signals. Baseline reps ran under heavier external load than after reps 2-3.
- Modeled 2ms/statement is an assumption about deployed D1 RTT, not a measurement of Cloudflare D1.
- Candidate further win not landed (timebox): relay path (22% of traffic) still does room SELECT + INSERT...SELECT; merging into one statement with fallback SELECT on failure would remove another round-trip but changes error-path body-read ordering and needs deeper review.
- POST /signals still re-reads room after token hash; token hash + crypto.randomUUID remain per-request CPU and are not removable without semantic changes.
- Harness in-memory node:sqlite is much faster than real D1; therefore latency here is an application-CPU floor, D1 value comes from modeled scenario.
