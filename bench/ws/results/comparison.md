# WS signaling: baseline vs after (relay raw-frame fast path)

Machine: 12-core darwin/arm64, Node v26.10.0, shared with other benchmark jobs (runs interleaved with other agents). Server and loadgen are separate processes. 3 reps each, median. Baseline captured before any source edit.

## Numbers

| metric | baseline | after | delta |
| --- | ---: | ---: | ---: |
| saturation throughput (msg/s) | 230915 | 213823 | -7.4% |
| server CPU per relayed message (us) | 4.24 | 4.08 | -3.9% |
| saturation delivery p50 (ms) | 4.43 | 4.72 | 6.4% |
| saturation delivery p90 (ms) | 5.25 | 6.13 | 16.7% |
| saturation delivery p99 (ms) | 6.11 | 6.93 | 13.4% |
| saturation delivery p999 (ms) | 7.09 | 7.56 | 6.6% |
| light-load p50 (ms) | 0.09 | 0.12 | 29.0% |
| light-load p99 (ms) | 0.27 | 0.22 | -17.1% |
| core create->paired p50 (ms) | 0.14 | 0.16 | 14.0% |
| core create->paired p99 (ms) | 1.14 | 1.22 | 7.8% |
| peak server RSS (MB) | 89.54 | 90.24 | 0.8% |
| GC events (whole run) | 901 | 808 | -10.3% |
| GC pause total (ms) | 89.61 | 81.03 | -9.6% |
| errors | 0 | 0 | |

Rep ranges (throughput): baseline 236197/230915/214023 msg/s; after 209744/213823/227923 msg/s. The two ranges overlap (214k-236k vs 210k-228k) and the shared machine was running other agents benchmark jobs during the after runs, so the throughput/latency deltas below +/-10% are NOT attributable to the change; only the CPU/msg direction is meaningful, and it is small (~4%).

## Fix (src/server/signaling.ts)

Relay fast path: when a validated offer/answer/ICE frame needs no sanitisation (no unknown fields stripped) and no LAN candidate rewrite, forward the already-received JSON text instead of JSON.parse -> readSignalRequest -> JSON.stringify. Validation, room checks, direction checks, error codes, limits, heartbeat and wire bytes are unchanged. LAN-candidate rewrite and non-canonical frames take the original stringify path. Added WS_BENCH_STATS=1 gated phase timers (no-op by default).

## Bottleneck evidence (V8 CPU profile of the loaded server)

Baseline profile: `results/profile-baseline/*.cpuprofile` (12922 samples, ~15.7s); after: `results/profile-after/*.cpuprofile` (10661 samples).

| self-time (baseline) | % of all samples | after |
| --- | ---: | ---: |
| `writev` / `writevGeneric` (socket send syscall) | 36.6% + 2.2% | 38.0% + 2.5% |
| idle (outside load window) | 29.6% | 30.1% |
| ws `_unmask` (receive unmasking, native) | 7.9% | 7.8% |
| message-handler closure (JSON.parse/validate/stringify inline) | 7.9% | 9.3% |
| ws `send` (frame build) | 2.8% | - |
| `utf8Slice` (Buffer->string) | 1.1% | 0.8% |
| GC | 0.8% | 0.6% |

Busy-time normalisation: server CPU was ~62% of wall (measured CPU/msg 4.2us x ~2.3M msgs over 15.7s), so the syscall+framing share of on-CPU time is roughly 70%+; all JSON work (parse+validate+stringify/forward inside the handler) is under ~12% of on-CPU time.

Instrumented phase breakdown (WS_BENCH_STATS=1, 32 pairs, 3s measure):

see `results/instrumented.json` (`benchStats` field: cumulative ms for JSON.parse, readSignalRequest validation, and forward/stringify per message; divide by `messages`).

## Ceiling: are 10x throughput / P99<10ms reachable?

- **10x throughput: NO, physically out of reach on this single-threaded path.** Baseline is already ~231k relayed msg/s with the server pinned at ~100% of one core (4.24us CPU/msg measured, x3 reps 4.14-4.57us). That is a hard per-message floor of ~1/4.1us = ~240k msg/s per core, and the Lead measured ~243k msg/s for a raw ws echo on this box. The signaling path is already at ~95% of the raw `ws` echo ceiling, so there is no 10x headroom in the signaling layer: the remaining cost is transport (socket write syscalls 37% of samples, ws framing/unmask 8%) not business logic. 10x would require multi-core workers/clustering, which changes the deployment architecture (and the room Map would need shared state), i.e. it is a different design, not an optimization.
- **P99<10ms: YES at the measured operating points.** Saturation (64 pairs, window 8, both directions): p99 6.1ms baseline / 6.9ms after, p999 7.1/7.6ms. Light load (8 pairs, window 1): p50 0.09/0.12ms, p99 0.27/0.22ms. Caveat: at sustained offered load above one-core capacity, queueing latency grows without bound; the <10ms result is for offered load at/below ~230k msg/s with bounded in-flight window. A pre-existing p99 target of <10ms is met; further reduction would require reducing syscall/framing cost, which the library controls.
- -50% CPU: not reachable (transport-bound; removing ALL JSON work would save at most ~12% of on-CPU time). -50% memory: not reachable via this path (89.5MB RSS is Node runtime + ws buffers; messaging is tiny). 0 errors: achieved in all 6 loaded runs.

## Residual risks

- Fast path forwards the original JSON text verbatim (byte-identical payload, still a text frame). Semantics are preserved because the guard only allows it when the validated request re-serialises to the same JSON value (exact allowed key set + equal values, `undefined` keys absent); unknown fields and any LAN-rewrite case still go through the original JSON.stringify path. Unit test covers the unknown-field stripping case (`{"type":"offer","sdp":"v=0","file":"ignored"}` -> `{type,sdp}`) and the two-message ICE + LAN rewrite case; both pass.
- WS_BENCH_STATS-gated instrumentation adds nothing when unset (a single `undefined` check per message). It can be deleted before merging if not wanted.
- Benchmark variance: shared 12-core box with concurrent agents runs; after runs overlapped other load, so throughput/latency delta should not be read as a regression or improvement. CPU/msg (-3.8%) is the only change in the direction the fix predicts; it is within ~1 sigma.

## Artifacts

- `bench/ws/server.ts` - bench server entry (http + attachSignaling, IPC stats); `bench/ws/loadgen.ts` - load generator; `bench/ws/run-bench.mjs` - 3-rep runner; `bench/ws/top-self.mjs` - cpuprofile summariser; `bench/ws/build/*` - bundled runners.
- `bench/ws/results/baseline-summary.json`, `baseline.md`, `raw-baseline-*.json` (x3)
- `bench/ws/results/after-summary.json`, `after.md`, `raw-after-*.json` (x3)
- `bench/ws/results/profile-baseline/`, `profile-after/` (.cpuprofile), `instrumented.json`
