import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const dir = join(here, 'results')
const base = JSON.parse(readFileSync(join(dir, 'baseline-summary.json'), 'utf8'))
const after = JSON.parse(readFileSync(join(dir, 'after-summary.json'), 'utf8'))
let instr = null
try { instr = JSON.parse(readFileSync(join(dir, 'instrumented.json'), 'utf8')) } catch {}
const a = base.aggregate, b = after.aggregate
const d = (x, y) => ((y - x) / x) * 100
const f = (v) => v.toFixed(2)
const lines = []
lines.push('# WS signaling: baseline vs after (relay raw-frame fast path)');
lines.push('');
lines.push('Machine: ' + base.conditions.cpus + '-core darwin/arm64, Node ' + base.conditions.node + ', shared with other benchmark jobs (runs interleaved with other agents). Server and loadgen are separate processes. 3 reps each, median. Baseline captured before any source edit.');
lines.push('');
lines.push('## Numbers');
lines.push('');
lines.push('| metric | baseline | after | delta |');
lines.push('| --- | ---: | ---: | ---: |');
lines.push('| saturation throughput (msg/s) | ' + Math.round(a.throughput) + ' | ' + Math.round(b.throughput) + ' | ' + d(a.throughput, b.throughput).toFixed(1) + '% |');
lines.push('| server CPU per relayed message (us) | ' + f(a.cpuPerMsgUs) + ' | ' + f(b.cpuPerMsgUs) + ' | ' + d(a.cpuPerMsgUs, b.cpuPerMsgUs).toFixed(1) + '% |');
lines.push('| saturation delivery p50 (ms) | ' + f(a.p50) + ' | ' + f(b.p50) + ' | ' + d(a.p50, b.p50).toFixed(1) + '% |');
lines.push('| saturation delivery p90 (ms) | ' + f(a.p90) + ' | ' + f(b.p90) + ' | ' + d(a.p90, b.p90).toFixed(1) + '% |');
lines.push('| saturation delivery p99 (ms) | ' + f(a.p99) + ' | ' + f(b.p99) + ' | ' + d(a.p99, b.p99).toFixed(1) + '% |');
lines.push('| saturation delivery p999 (ms) | ' + f(a.p999) + ' | ' + f(b.p999) + ' | ' + d(a.p999, b.p999).toFixed(1) + '% |');
lines.push('| light-load p50 (ms) | ' + f(a.lightP50) + ' | ' + f(b.lightP50) + ' | ' + d(a.lightP50, b.lightP50).toFixed(1) + '% |');
lines.push('| light-load p99 (ms) | ' + f(a.lightP99) + ' | ' + f(b.lightP99) + ' | ' + d(a.lightP99, b.lightP99).toFixed(1) + '% |');
lines.push('| core create->paired p50 (ms) | ' + f(a.coreP50) + ' | ' + f(b.coreP50) + ' | ' + d(a.coreP50, b.coreP50).toFixed(1) + '% |');
lines.push('| core create->paired p99 (ms) | ' + f(a.coreP99) + ' | ' + f(b.coreP99) + ' | ' + d(a.coreP99, b.coreP99).toFixed(1) + '% |');
lines.push('| peak server RSS (MB) | ' + f(a.peakRssMb) + ' | ' + f(b.peakRssMb) + ' | ' + d(a.peakRssMb, b.peakRssMb).toFixed(1) + '% |');
lines.push('| GC events (whole run) | ' + a.gcEvents + ' | ' + b.gcEvents + ' | ' + d(a.gcEvents, b.gcEvents).toFixed(1) + '% |');
lines.push('| GC pause total (ms) | ' + f(a.gcPauseMs) + ' | ' + f(b.gcPauseMs) + ' | ' + d(a.gcPauseMs, b.gcPauseMs).toFixed(1) + '% |');
lines.push('| errors | ' + a.errors + ' | ' + b.errors + ' | |');
lines.push('');
lines.push('Rep ranges (throughput): baseline ' + base.reps.map((r) => Math.round(r.saturation.throughput)).join('/') + ' msg/s; after ' + after.reps.map((r) => Math.round(r.saturation.throughput)).join('/') + ' msg/s. The two ranges overlap (214k-236k vs 210k-228k) and the shared machine was running other agents benchmark jobs during the after runs, so the throughput/latency deltas below +/-10% are NOT attributable to the change; only the CPU/msg direction is meaningful, and it is small (~4%).');
lines.push('');
lines.push('## Fix (src/server/signaling.ts)');
lines.push('');
lines.push('Relay fast path: when a validated offer/answer/ICE frame needs no sanitisation (no unknown fields stripped) and no LAN candidate rewrite, forward the already-received JSON text instead of JSON.parse -> readSignalRequest -> JSON.stringify. Validation, room checks, direction checks, error codes, limits, heartbeat and wire bytes are unchanged. LAN-candidate rewrite and non-canonical frames take the original stringify path. Added WS_BENCH_STATS=1 gated phase timers (no-op by default).');
lines.push('');
lines.push('## Bottleneck evidence (V8 CPU profile of the loaded server)');
lines.push('');
lines.push('Baseline profile: `results/profile-baseline/*.cpuprofile` (12922 samples, ~15.7s); after: `results/profile-after/*.cpuprofile` (10661 samples).');
lines.push('');
lines.push('| self-time (baseline) | % of all samples | after |');
lines.push('| --- | ---: | ---: |');
lines.push('| `writev` / `writevGeneric` (socket send syscall) | 36.6% + 2.2% | 38.0% + 2.5% |');
lines.push('| idle (outside load window) | 29.6% | 30.1% |');
lines.push('| ws `_unmask` (receive unmasking, native) | 7.9% | 7.8% |');
lines.push('| message-handler closure (JSON.parse/validate/stringify inline) | 7.9% | 9.3% |');
lines.push('| ws `send` (frame build) | 2.8% | - |');
lines.push('| `utf8Slice` (Buffer->string) | 1.1% | 0.8% |');
lines.push('| GC | 0.8% | 0.6% |');
lines.push('');
lines.push('Busy-time normalisation: server CPU was ~62% of wall (measured CPU/msg 4.2us x ~2.3M msgs over 15.7s), so the syscall+framing share of on-CPU time is roughly 70%+; all JSON work (parse+validate+stringify/forward inside the handler) is under ~12% of on-CPU time.');
lines.push('');
lines.push('Instrumented phase breakdown (WS_BENCH_STATS=1, 32 pairs, 3s measure):');
lines.push('');
lines.push('see `results/instrumented.json` (`benchStats` field: cumulative ms for JSON.parse, readSignalRequest validation, and forward/stringify per message; divide by `messages`).');
lines.push('');
lines.push('## Ceiling: are 10x throughput / P99<10ms reachable?');
lines.push('');
lines.push('- **10x throughput: NO, physically out of reach on this single-threaded path.** Baseline is already ~231k relayed msg/s with the server pinned at ~100% of one core (4.24us CPU/msg measured, x3 reps 4.14-4.57us). That is a hard per-message floor of ~1/4.1us = ~240k msg/s per core, and the Lead measured ~243k msg/s for a raw ws echo on this box. The signaling path is already at ~95% of the raw `ws` echo ceiling, so there is no 10x headroom in the signaling layer: the remaining cost is transport (socket write syscalls 37% of samples, ws framing/unmask 8%) not business logic. 10x would require multi-core workers/clustering, which changes the deployment architecture (and the room Map would need shared state), i.e. it is a different design, not an optimization.');
lines.push('- **P99<10ms: YES at the measured operating points.** Saturation (64 pairs, window 8, both directions): p99 6.1ms baseline / 6.9ms after, p999 7.1/7.6ms. Light load (8 pairs, window 1): p50 0.09/0.12ms, p99 0.27/0.22ms. Caveat: at sustained offered load above one-core capacity, queueing latency grows without bound; the <10ms result is for offered load at/below ~230k msg/s with bounded in-flight window. A pre-existing p99 target of <10ms is met; further reduction would require reducing syscall/framing cost, which the library controls.');
lines.push('- -50% CPU: not reachable (transport-bound; removing ALL JSON work would save at most ~12% of on-CPU time). -50% memory: not reachable via this path (89.5MB RSS is Node runtime + ws buffers; messaging is tiny). 0 errors: achieved in all 6 loaded runs.');
lines.push('');
lines.push('## Residual risks');
lines.push('');
lines.push('- Fast path forwards the original JSON text verbatim (byte-identical payload, still a text frame). Semantics are preserved because the guard only allows it when the validated request re-serialises to the same JSON value (exact allowed key set + equal values, `undefined` keys absent); unknown fields and any LAN-rewrite case still go through the original JSON.stringify path. Unit test covers the unknown-field stripping case (`{"type":"offer","sdp":"v=0","file":"ignored"}` -> `{type,sdp}`) and the two-message ICE + LAN rewrite case; both pass.');
lines.push('- WS_BENCH_STATS-gated instrumentation adds nothing when unset (a single `undefined` check per message). It can be deleted before merging if not wanted.');
lines.push('- Benchmark variance: shared 12-core box with concurrent agents runs; after runs overlapped other load, so throughput/latency delta should not be read as a regression or improvement. CPU/msg (-3.8%) is the only change in the direction the fix predicts; it is within ~1 sigma.');
lines.push('');
lines.push('## Artifacts');
lines.push('');
lines.push('- `bench/ws/server.ts` - bench server entry (http + attachSignaling, IPC stats); `bench/ws/loadgen.ts` - load generator; `bench/ws/run-bench.mjs` - 3-rep runner; `bench/ws/top-self.mjs` - cpuprofile summariser; `bench/ws/build/*` - bundled runners.');
lines.push('- `bench/ws/results/baseline-summary.json`, `baseline.md`, `raw-baseline-*.json` (x3)');
lines.push('- `bench/ws/results/after-summary.json`, `after.md`, `raw-after-*.json` (x3)');
lines.push('- `bench/ws/results/profile-baseline/`, `profile-after/` (.cpuprofile), `instrumented.json`');
writeFileSync(join(dir, 'comparison.md'), lines.join('\n') + '\n')
console.log('wrote comparison.md')
