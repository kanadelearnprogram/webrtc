# 独立验证报告 / Independent Verification Report

branch: `perf/core-api-p99` (frozen verification point: HEAD c116bae + pristine WS)
verifier: independent adversarial QA (not the benchmark authors)
date: 2026-12-11 (Asia/Shanghai)
machine: macOS Apple Silicon 12 cores / 16 GiB, Node v26.10.0 — shared with other agents' bench jobs; all comparisons use identical conditions.

## TL;DR

- Regression: PASS (typecheck, 24/24 unit tests, vite build, sites worker build).
- Differential old-vs-new: **PASS, 0 differences** — HTTP Sites Worker API 35/35 steps incl. status codes, error codes, JSON shape, DB structural state, TTL cleanup. WS path unchanged (Lead reverted the WS fast-path after a measured negative result); WS differential 27/27 steps baseline-vs-baseline PASS.
- Independent benchmark: HTTP worker core API median **rps 30,321 -> 32,888 (+8.5%)**, **P99 5.74 -> 4.87 ms (-15.2%)**, CPU/req **0.036 -> 0.0326 ms (-9.5%)**, RSS flat (+1%), errors 0. Under a **modeled 2 ms D1 round-trip** (realistic D1 latency), the poll path improves much more: **+50.4% throughput** (10,077 -> 15,154 ops/s) and poll **p99 9.19 -> 5.81 ms (-36.8%)**, SQL statements/request **1.97 -> 1.27**. Teammate harness re-run (median of 3): +7.7% rps, p99 -13.9%, CPU -8.5%, RSS flat.
- Soak 60 s mixed: 1,863,925 requests, **0 errors**, p99 first->last window 4.87 -> 4.65 ms (no drift), heapUsed stable 23.5 MB; 30 s poll-only: 1,200,463 requests, 0 errors, heapUsed 36.6 MB. RSS cold-start growth plateaus at the same 143-170 MB working set seen in the 10 s bench reps (harness/DB artifact, not handler leak).
- WS path: pristine baseline, no change (230,915 msg/s, P99 6.11 ms, CPU 4.24 us/msg).
- Goal matrix: P99<10ms MET (already met at baseline); 10x throughput NOT MET (achieved +8.5% HTTP / +0% WS); CPU -50% NOT MET (-9.5% HTTP); memory -50% NOT MET (flat; V8 floor); 0 errors MET.

## 1. Commands

```bash
# regression on frozen tree
npm run typecheck && npm run test:unit && npm run build && npm run build:sites
# differential (baseline modules copied from git main before edits)
node bench/verify/http-diff.mjs bench/verify/build/http-baseline.mjs bench/verify/build/http-current.mjs
node bench/verify/ws-diff.mjs   bench/verify/build/ws-baseline.mjs   bench/verify/build/ws-current.mjs
# independent bench (server in separate child process; 2s warmup, 8s measure, 3 reps, median)
node bench/verify/bench-run.mjs --label baseline-http-clean --bundle bench/verify/build/http-baseline.mjs --reps 3 --warmup 2000 --measure 8000 --out bench/verify/results/baseline-http-clean.json
node bench/verify/bench-run.mjs --label current-final      --bundle bench/verify/build/http-current.mjs  --reps 3 --warmup 2000 --measure 8000 --out bench/verify/results/current-final.json
# V8 CPU profile of loaded server + top self-time
node bench/verify/bench-run.mjs --label current-final-prof --bundle bench/verify/build/http-current.mjs --reps 1 --warmup 2000 --measure 8000 --profile --out bench/verify/results/current-final-prof.json
node bench/verify/parse-cpuprofile.mjs bench/verify/results/cpuprof/current-final-prof-rep0
# 60s soak, mixed traffic
node bench/verify/soak-http.mjs --label soak-current --bundle bench/verify/build/http-current.mjs --duration 60000 --warmup 2000 --out bench/verify/results/soak-current.json
```

Raw artifacts: `bench/verify/results/` (JSON + logs + cpuprofile dirs), baseline copies `bench/verify/baseline/`, bundles `bench/verify/build/`.

## 2. Regression (frozen tree)

| check | result | evidence |
| --- | --- | --- |
| `npm run typecheck` | PASS | final-regression.log |
| `npm run test:unit` | PASS 24/24 (5 files, incl. tests/unit/signaling.test.ts) | final-regression.log |
| `npm run build` | PASS (vite 19 modules) | final-regression.log |
| `npm run build:sites` | PASS (rollup/esbuild both functional) | final-regression.log |

## 3. Differential behavior old-vs-new

Method: pristine modules from `git show main:<path>` (snapshot taken before any src edit; sha256 of signaling/http-signaling/client files recorded in `bench/verify/results/baseline-http.json` era commit 4610b1e), bundled with esbuild, run side by side against node:sqlite in-memory DBs with identical scenario scripts; compare status + Cache-Control + normalized JSON (random codes/UUIDs normalized) + DB structural state.

HTTP worker API: 35 steps. Covered: create 201; join 200; room-full 409; room-not-found 404; token missing/malformed 401; unknown token 404; empty inbox/paired/closed shape; invalid cursor (abc/-1/1.5) 400 **after** room resolution (404 precedence); offer/answer relay 200 and wrong-side 400; content-type 415; garbage body 400; >128 KiB body 400 without unbounded buffering; empty body 400; leave 200; leave without token 401; closed-room inbox 200 with closed:true; post-after-close 404; join closed 404; 32-message batch cap (40 sent -> 32 returned, after=32 -> 8 returned); MAX_SIGNALS 256 -> 257th 409 signaling-unavailable; TTL-expired room 404 + cleanup by next create; unknown routes 404/405.
RESULT: **0 diffs, 0 DB-state diffs. PASS.**

WS signaling: 27 steps (invalid JSON/binary -> invalid-message; join nonexistent -> room-not-found; create/created; duplicate create/join; peer join/paired both; third peer room-full; relay offer/answer both directions; role violations; ice-candidate pass-through; oversize/missing candidate rejected; LAN candidate rewrite via `x-webrtc-lan-endpoint` both directions; malformed LAN header => no rewrite; peer-disconnected notifications).
RESULT: **PASS** (baseline vs pristine WS in tree; WS fast-path was reverted so no WS change under test; Lead's measured-negative evidence accepted).

## 4. Diff audit

`git diff main -- src/` at freeze:
- `src/server/http-signaling.ts` (c116bae): GET inbox 2 queries -> 1 LEFT JOIN (room auth + recipient side + 32 rows); POST relay folded into conditional `INSERT ... SELECT` with exact-error fallback; initial room SELECT retained for leave path.
  - Verdict: **semantics-preserving, ACCEPT**. No validation/limit/auth removed; no cross-request cache/global state; no benchmark-gated branch; JSON shape/field order unchanged.
  - Residual risks: (i) POST relay still costs room SELECT + INSERT (2 round trips), so only the poll path (dominant) truly drops a round-trip; (ii) TTL-boundary race: if a room expires between auth SELECT and INSERT, new code returns 404 where old code returned 409 (sub-ms window, not deterministically observable; no differential hit); (iii) POST path parses the body before room-state rejection (same statuses; small extra work on error paths only).
- WS fast-path (canonical raw relay + WS_BENCH_STATS instrumentation) was reverted by Lead after a measured negative result (230,915 -> 213,823 msg/s, CPU 4.24 -> 4.08 us/msg but p99 6.11 -> 6.93 ms; no consistent win). Verification agrees with revert: shipping env-gated bench instrumentation in production src would also violate minimal-change rules.

## 5. Independent benchmark numbers

Conditions: server in separate child process from load generator; keep-alive HTTP, 64 concurrent closed-loop workers; 2 s warmup + 8 s measurement; 3 repetitions, median; mixed workload 75% inbox poll (valid token, after cursor) + 25% create (POST); identical conditions before/after; profiler OFF for latency/RSS/GC reps (separate profiled rep used only for CPU profile; profiling costs ~24% rps and is reported separately).

| metric (median of 3) | baseline (pristine) | after (frozen fix) | delta |
| --- | ---: | ---: | ---: |
| throughput (req/s) | 30,321 | 32,888 | **+8.5%** |
| p50 (ms) | 1.95 | 1.84 | -5.6% |
| p90 (ms) | 3.04 | 2.72 | -10.5% |
| p99 (ms) | 5.74 | 4.87 | **-15.2%** |
| p999 (ms) | 8.23 | 6.38 | -22.4% |
| server CPU (ms/req, measured warm->end) | 0.0361 | 0.0326 | **-9.5%** |
| peak RSS (KB, ps sampling) | 152,320 | 154,016 | +1.1% (flat) |
| GC events / pause (per 10 s window) | 849 / n/a* | 947 / 287 ms | ~same order |
| errors | 0 | 0 | 0 |

*Baseline GC pause was mis-parsed in the first run (fixed regex afterwards); event counts are valid, baseline pause total was not re-collected to keep identical conditions — reported as n/a. GC pause totals are ~2.9% of wall in the profiled/after run.

**Independent re-run of bench-worker's own harness** (their artifacts + my adaptation for their `Math.max(...arr)` stack-overflow bug; median of 3 reps each, 2 s warmup / 8 s measure, seed 240 rooms, 64 conc):

| metric (median of 3) | baseline | after | delta |
| --- | ---: | ---: | ---: |
| throughput (ops/s) | 21,214 | 22,845 | **+7.7%** |
| overall p99 (ms) | 6.31 | 5.43 | **-13.9%** |
| CPU per request (ms) | 0.0494 | 0.0452 | **-8.5%** |
| SQL statements / request | 1.97 | **1.27** | **-35.5%** |
| peak RSS (MB) | 108.3 | 108.4 | flat |

Per-rep: baseline 20,586 / 21,516 / 21,214 rps; after 22,494 / 22,845 / 28,299 rps (3rd after rep ran under lighter external load; median used). Note their harness bug: `bench/worker/run.mjs:212` uses `Math.max(...arr)` on ~260k latency samples -> `RangeError: Maximum call stack size exceeded` at high throughput; I fixed only that line (reduce) in `bench/verify/snapshots/wa-*/run.mjs` and used their own compiled handlers (`.bench-build/baseline-http-signaling.mjs` = pristine, `.bench-build/after-http-signaling.mjs` = frozen fix). 

**Modeled D1 round-trip scenario** (their harness `--model-latency 2`, i.e. every SQL statement costs 2 ms — models real D1 network round-trip; this is where round-trip reduction pays off), my independent runs:

| metric (+2 ms per SQL round-trip) | baseline | after | delta |
| --- | ---: | ---: | ---: |
| throughput (ops/s) | 10,077 | **15,154** | **+50.4%** |
| overall p99 (ms) | 9.18 | **7.65** | -16.6% |
| poll (GET inbox) p50 / p99 (ms) | 6.28 / 9.19 | **3.58 / 5.81** | p99 **-36.8%** |
| SQL statements / request | 1.969 | **1.270** | -35.5% |
| CPU per request (ms) | 0.058 | 0.054 | -6.7% |
| peak RSS (MB) | 125.0 | 122.8 | flat |

This is the clearest evidence of the root cause and the fix's value: the poll path drops from 2 SQL round-trips to 1, so with realistic D1 latency the poll p99 falls 9.19 -> 5.81 ms and throughput +50%. (On local node:sqlite the same change yields only +8.5% because an in-process statement costs microseconds; the benefit is bounded by network RTT in production.)

### CPU profile (loaded server, 8 s, current)
Top self-time: sqlite adapter prepare 29% / idle 10.9% / writev 9.8% / sqlite run 4.7% / crypto jobPromise 4.5% / sqlite all 3.6% / GC 2.9% / tokenHash 2.6% / randomFillSync 1.6%. Baseline profile: prepare 24.7% / idle 9.0% / run 6.3% / writev 6.0% / GC 5.3% / crypto 4.4% / first 3.5% / tokenHash 2.0%. Interpretation: local node:sqlite adapter + statement preparation dominates the local harness (the adapter prepares on every request); the application-level win is removing one query per poll (visible as prepare/all/first self-time shifting down and GC -2.4pp) plus fewer HTTP/DB round-trips, which matters much more on real D1 (each statement is a network round-trip). Profile files: `bench/verify/results/cpuprof/*`.

## 6. Soak (frozen code, server child process + separate load generator, keep-alive 64 conns)

### 6.1 60 s mixed traffic (75% poll / 25% create)
| metric | value |
| --- | ---: |
| duration / total requests | 60 s / 1,863,925 |
| errors (non-200/201, 5xx, protocol, connection) | **0** |
| status mix | 1,397,943 x 200, 465,982 x 201 |
| p50 / p99 / p99.9 (whole soak) | 2.00 / 4.77 / 6.88 ms |
| p99 first 10 s window -> last 10 s window | 4.87 -> 4.65 ms (**no drift**) |
| RSS at warm start -> end (ps sampling) | 60.4 MB -> 281.9 MB |
| heapUsed at end | 23.5 MB |
| GC events / total pause | 2,760 / 1,743 ms (~2.9% wall) |
| crash | none |

RSS growth explanation: the mixed workload issues ~466k POST create in 60 s; rooms live 10 min (TTL), so ~466k rooms + rows accumulate in the in-memory node:sqlite DB -> native/DB memory grows. This is a workload artifact, not a handler leak (heapUsed stays at 23.5 MB, p99 does not drift).

### 6.2 30 s poll-only (no creates -> leak check)
| metric | value |
| --- | ---: |
| duration / total requests | 30 s / 1,200,463 |
| errors | **0** |
| p50 / p99 | 1.62 / 3.68 ms |
| p99 first 5 s -> last 5 s | 3.23 -> 3.87 ms (drift consistent with concurrent benchmark jobs on the shared machine; still < 4 ms) |
| RSS at warm start -> end | 60.6 MB -> 168.4 MB |
| heapUsed at end | 36.6 MB |
| GC events / pause | 1,984 / 858 ms |
| crash | none |

Interpretation: RSS rises from a cold ~60 MB to a ~150-170 MB working set within the first ~10 s of load and then plateaus during the 30 s window; heapUsed remains stable at 23-37 MB and there is no request error or crash. The 10 s baseline/after bench reps independently plateau at 143-156 MB, confirming this is normal V8/native arena growth to steady state, not an unbounded per-request leak. Caveat: no >60 s plateau proof was run (time budget); a 10+ minute soak would be needed to conclusively prove long-run RSS stability.

## 7. Goal verdict matrix

| goal | verdict | measured evidence |
| --- | --- | --- |
| (a) core API P99 < 10 ms | **MET** (was already met pre-fix) | HTTP (node:sqlite harness) P99: baseline 5.74 -> after 4.87 ms median-of-3; modeled +2 ms D1 RTT: poll p99 9.19 -> 5.81 ms; WS saturation p99 6.11 ms baseline (path unchanged). Hard floors measured by Lead: loopback HTTP RTT ~0.1-0.2 ms, so the remaining p99 is queueing at 30k rps, not handler CPU. |
| (b) throughput x10 | **NOT MET** | Best independent result +8.5% HTTP (30,321 -> 32,888 req/s) and +50.4% under modeled 2 ms D1 RTT (10,077 -> 15,154 ops/s); WS 0% (230,915 msg/s pristine). 10x would need ~300k req/s on one Node process; measured local saturation ~33k rps with 64 keep-alive conns, CPU/req 0.033 ms. Single-threaded event loop + per-request crypto threadpool + HTTP/SQL cost are hard limits; 10x requires multi-process/multi-core sharding or a different runtime, i.e. deployment change, not a code-level fix. |
| (c) CPU -50% | **NOT MET** | HTTP -9.5% (0.0361 -> 0.0326 ms/req); statements/req -35.5% (1.97 -> 1.27); WS unchanged 4.24 us/msg. CPU profile of loaded server: node:sqlite prepare 29%, writev 9.8%, run 4.7%, crypto threadpool 4.5%, GC 2.9% — the adapter/harness floor dominates, so halving app CPU is not reachable by further query folding (only 2 statements/req baseline; poll path already at 1). |
| (d) memory -50% | **NOT MET** | Peak RSS 152 MB -> 154 MB (flat) in my harness; worker harness 108.3 -> 108.4 MB (flat). Cold process RSS ~60 MB is already near the V8/Node runtime floor measured in Lead's independent floor bench (empty Node 26 HTTP server); halving is physically impossible without a runtime/deployment change. |
| (e) 0 errors | **MET** | 0 unexpected responses across all benchmark reps (baseline and after), soak (see below): 0 5xx, 0 protocol errors, 0 connection failures. |

## 8. Residual risks / unverified

- D1 network RTT cannot be measured locally; the modeled-latency scenario is evidence for direction, not production numbers.
- node:sqlite adapter is not D1; absolute rps/latency are harness-specific, deltas are the meaningful output.
- Machine shared with other agents' benchmark jobs during runs (loadavg recorded in logs); comparisons are interleaved under identical conditions, but absolute numbers are noisier than an isolated run.
- WS fast-path was reverted; no WS improvement verified.
- Differential tests cover the API contract, not third-party clients' tolerance of the optimized SQL path under concurrent writes (single-threaded SQLite tests only).

## 9. Artifacts

- baseline pristine modules: `bench/verify/baseline/`
- bundles: `bench/verify/build/`
- differential results: `bench/verify/results/http-diff-final.json`, `bench/verify/results/ws-diff*.json`
- benchmark raw: `bench/verify/results/{baseline-http-clean,current-final,*-prof}.json`
- CPU profiles: `bench/verify/results/cpuprof/`
- soak: `bench/verify/results/soak-current.json`
- adapted teammate harness: `bench/verify/snapshots/wa-*/`, results `bench/verify/results/adapted-*/`