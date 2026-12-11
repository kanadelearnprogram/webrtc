# R3-A: hash-worker receive "hang" — root cause, fix, browser e2e (task-10)

Branch `perf/r3/worker-fix`, based on round-2 integration `5649e78`. Node v26.10.0, Apple M6 12-core/16 GiB, shared machine.

## 1. Root cause: harness worker leak, not a product bug

The round-2 "reproducible Node recv-worker hang" is caused by the **bench scenario leaking one Worker per iteration**, not by the product code:

- Round-2 `bench/offload/bench-common.ts` (recv-64m scenario) created `createReceivedHashFast(64 MiB, spawnNodeWorker)` **once per 64 MiB iteration** and never called `hasher.dispose()`. At HEAD, `receivedHashFromWorker.verify()` did not release the worker, so every iteration leaked: a Worker thread + its MessagePort + its WASM heap + a 4 MiB buffer pool.
- Deterministic repro (exact scenario + stall watchdog + lifecycle counters, pre-fix): after ~5 min / 532k block steps, stall with **`workers {created:173, exited:0, terminated:0}`**, **173 live MessagePorts**, **RSS 3709 MiB**, idle 0% CPU, no RESULT. The orchestrator's earlier symptoms both follow: a run that never reaches RESULT (resource/thread exhaustion while creating yet another Worker) and a run that prints RESULT but never exits (leaked MessagePorts keep the Node event loop alive).
- The real `TransferSession` always calls `hasher.dispose()` via `succeed()`/`stop()`/`sink.abort()` paths, so the leak does not exist in the shipped receive flow — this was **bench-only**. No protocol/wire/digest change was needed.

Evidence chains: pre-fix repro line above; post-fix repeat (same scenario, 2 runs): RESULT in ~32–33 s, `workers {created:151/156, terminated:151/156, exited:151/156}`, only Sockets as active handles, **peak RSS 444/430 MiB** (vs 3709 MiB), no stall. Artifact: `bench/offload/results/browser-raw.txt` (browser) and console logs in this summary.

## 2. Fixes

Harness (root cause): `bench/offload/bench-common.ts` recv scenario now wraps the receive loop in `try/finally { hasher.dispose() }`; added R3 stall watchdog + worker lifecycle counters (`created/terminated/exited/errored/messages`) so a future leak fails loudly. New deterministic repro `bench/offload/r3-repro.ts`.

Product hardening (`src/client/crypto.ts`, semantics unchanged):
1. `verify()` is terminal → closes/terminates the worker in `finally`, so a caller that forgets `dispose()` cannot leak a thread per transfer; subsequent `update()/verify()` throw a deterministic error instead of posting into a terminated worker (which would hang).
2. `fail()` now rejects a pending backpressure `creditWaiter` (and `digestWaiter`) instead of only resolving them: a worker that dies while the 4 MiB in-flight cap is saturating previously left the awaited `update()` pending forever (transfer stalled until the 60 s inactivity timeout). Now the receive loop rejects immediately.

Regression tests `tests/unit/hash-worker-lifecycle.test.ts` (3 tests, fake Worker implementing the real message protocol):
- verify() releases the worker without dispose() and dispose is idempotent — **fails on pre-fix code** (worker stayed alive);
- worker failure while backpressured rejects the awaited update instead of hanging — **fails on pre-fix code** (promise never settled);
- >8 MiB digest through worker path equals node:crypto, state not reusable after verify.

## 3. Chromium e2e A/B (worker vs in-process WASM), 100 MiB, dev server with `VITE_HASH_WORKER=1`

Playwright Chromium 159 headless, two pages, 100 MiB random file, disk-style save via OPFS handle, one run each back-to-back (identical conditions, ~2.4 s total wall each). Worker path confirmed engaged: receiver worker 1602 messages/0 errors, sender worker 102 messages/0 errors, module URL `/src/client/hash-worker.ts?worker_file&type=module`.

| metric | worker offload | in-process WASM (Worker forced undefined) | delta |
|---|---|---|---|
| sender pre-hash wall | 323.3 ms | 320.3 ms | ~equal |
| **sender main-thread task time during pre-hash** | **25.7 ms** | **237.1 ms** | **−89%** |
| receive window | 1580.6 ms | 1579.8 ms | ~equal |
| receive throughput | 63.3 MB/s | 63.3 MB/s | ~equal (browser path is write/DataChannel-bound, hash hidden) |
| **receiver main-thread task time during receive** | **181.7 ms** | **474.2 ms** | **−62%** |
| long tasks / event-loop lag during receive | 0 / 0 | 0 / 0 | — |
| SHA-256 equality (UI hash + OPFS-saved file spot digests) | PASS | PASS | — |
| worker errors | 0 | n/a | — |

Interpretation: the browser receive pipeline at 100 MiB in this headless two-page setup is IO-bound (~63 MB/s in both modes; per-64 KiB OPFS writes/DataChannel dominate), so offload does not raise wall throughput here — but it removes 62–89% of main-thread work, which is the actual goal of the worker. Long-task/jank counters are 0 in both because wasm hashes 64 KiB blocks in ~0.1–0.2 ms (no >50 ms tasks); CDP `TaskDuration` is the discriminating metric.

## 4. Verdict: is default-on safe?

- The reported hang was **bench-only** (missing dispose). No product deadlock was found in the shipped session flow, and the added hardening removes the two plausible product stall paths (leak on forgotten dispose; backpressure waiter never settled on worker failure).
- Browser e2e shows the worker path is functionally correct (digest + saved bytes equal), error-free, and materially better for UI responsiveness on 100 MiB transfers.
- Recommendation: **safe to default-on for the receive path under the existing guards** — size gate `WORKER_MIN_BYTES = 16 MiB` (smaller files stay on the faster in-process WASM path), worker feature-detection with in-process fallback, lazy spawn, 4 MiB in-flight cap. Keep `VITE_HASH_WORKER` as an explicit kill-switch/opt-out for one release. Sender pre-hash worker is also safe by the same evidence; it does not change pre-hash wall time, only main-thread occupancy.
- Residual risks: browser numbers are headless-shell, single-process, two-page loopback (not real WebRTC network); per-transfer worker startup (~10–30 ms, amortised ≥16 MiB); peak memory measured only as JS heap (worker/wasm memory not attributable from page); worker failure mid-transfer still fails that transfer (user-retryable) rather than resuming on main thread; the 4 MiB in-flight cap trades throughput for bounded memory (unmeasured on very fast links).

## 5. Gates

`npx tsc --noEmit` clean · `npx vitest run tests/unit` 27/27 pass · `npm run build` passes (worker chunk `hash-worker-*.js` 24.30 kB; lazy wasm chunk 18.01 kB gzip 6.87 kB; initial bundle unchanged).

## 6. Reproduce

```bash
cd /Users/kanade/proj/webrtc-r3-worker-fix
# deterministic hang repro (pre-fix code would stall; current code completes with bounded workers)
./node_modules/.bin/esbuild bench/offload/r3-repro.ts --bundle --format=esm --platform=node \
  --outfile=bench/offload/.build/r3-repro.mjs --external:hash-wasm --external:@noble/hashes
WATCHDOG_MS=90000 node bench/offload/.build/r3-repro.mjs
# regression tests
npx vitest run tests/unit/hash-worker-lifecycle.test.ts
# browser A/B (uses dev server on :43217 with VITE_HASH_WORKER=1)
PLAYWRIGHT_PORT=43217 npx playwright test --config bench/offload/playwright.config.ts
```
