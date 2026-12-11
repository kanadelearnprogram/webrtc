# ④ Data-plane SHA-256 acceleration — baseline vs candidate (task-7)

- Generated: 2026-12-11T02:5xZ; repo `perf/round2-shortest-path`, HEAD `5e45efb` (+ implementation already committed in 50a69f6)
- Host: Apple M6, 12 cores, 16 GiB; Node v26.10.0; shared machine (loadavg during runs ~2.3–7.7, see caveats)
- Method: every scenario in its own child process (`bench/offload/.build/bench-entry.mjs`), warmup 2 s + 3 × 8 s reps, median reported; mock DataChannel drains instantly (CPU ceiling, no network); `--trace-gc`; `process.cpuUsage()` = whole process, `process.threadCpuUsage()` = main thread only.
- Baseline = pristine `src/client/{crypto,flow,storage}.ts` copied with `git show HEAD:` into `bench/offload/baseline-src/` (the pre-optimization v1 data-plane code), bundled by esbuild. Candidate = current `src/client/` (hash-wasm streaming + Web Worker offload).
- Raw JSON: `bench/offload/results/raw.json` (`raw-partial.json` is the orchestrator checkpoint it was built from), console: `run-console.log`, digest proof: `digest-equality.json`, browser spec: `bench/offload/browser.spec.ts`.

## 1. Clean re-run (low-load, comparable within run): 64 MiB scenarios

| scenario | median MB/s | vs baseline | CPU ms/MiB | vs baseline | main-thread ms/MiB | main share | peak RSS |
|---|---|---|---|---|---|---|---|
| baseline hash-file (sender pre-hash, noble incremental) | 301.91 | — | 3.356 | — | 3.306 | 99% | 222 MiB |
| baseline recv-pipeline (64 MiB, hash 97% CPU in v1) | 250.96 | — | 3.959 | — | 3.671 | 93% | 467 MiB |
| baseline send-pipeline (unchanged by this work) | 2536.0 | — | 0.527 | — | 0.213 | 40% | 233 MiB |
| candidate hash-file, **hash-wasm in-process** | **497.16** | **+64.7%** | **2.058** | **−38.7%** | 2.008 | 98% | 282 MiB |
| candidate hash-file, **hash-wasm in worker** | 363.01 | +20.2% | 3.006 | −10.4% | **0.022** | **1%** | 293 MiB |
| candidate recv-pipeline, **hash-wasm in-process** | **422.61** | **+68.4%** | **2.452** | **−38.1%** | 2.190 | 89% | 480 MiB |

Reps (median of 3; bytes/wall per rep) in raw.json. Interpretations:

- **Faster WASM is the throughput lever**: hash-wasm 64 MiB probe 515–524 MB/s vs noble 308–315 MB/s (1.68×), which maps to +68% receive throughput because received-hash was 97% of receive CPU in v1.
- **Worker offload is the main-thread lever, not a throughput lever** when hashing is the bottleneck: main-thread CPU for received hashing drops 2.19 → ~0.8–1.0 ms/MiB (main share ~89% → ~19–25%); wall throughput of the worker path was measured in the earlier (higher-load) run: **319.7 MB/s** median vs 158.0 baseline recv in the same run (**+102%**, but that run's baseline is ~35% slower than the clean-run baseline; treat cross-run comparison as indicative). Worker pipeline measured at 312–322 MiB/s over 2.5–2.6 GiB per rep.
- **Sender worker pre-hash** moves essentially all main-thread CPU off the UI thread (0.022 ms/MiB, 1%) but is 27% slower end-to-end than in-process wasm at 64 MiB (Blob structured-clone + worker startup + per-MiB progress messages in Node). Per-transfer worker startup is amortised over file size, so this is a trade-off for UI responsiveness, not throughput.

Phase share from the 1.5 s explain loops (raw accumulated ms, per-variant loops process different byte counts, so compare shares not absolutes):
- baseline recv: decrypt 8.7%, **hash 91.2%**, sink/ack/verify <1%.
- candidate in-process recv: decrypt 14.1%, **hash 85.8%**, sink/ack/verify <1%.
- candidate worker recv: decrypt 42.8%, awaited hash.update 50.3% (includes credit/backpressure waits, not main-thread CPU), verify 6.6% (worker digest at end).

## 2. ≤ 8 MiB backends (probe: one process, 2 reps; not the full child-process protocol)

| backend | 8 MiB MB/s | 8 MiB ms/MiB | 64 MiB MB/s | 64 MiB ms/MiB |
|---|---|---|---|---|
| native `crypto.subtle.digest('SHA-256')` (used for files ≤ 8 MiB; unchanged) | 2488.0 | 0.402 | — | — |
| @noble/hashes incremental (baseline >8 MiB path) | 308.8 | 3.239 | 311.3 | 3.213 |
| hash-wasm streaming (new >8 MiB path) | 522.7 | 1.913 | 519.7 | 1.925 |
| (node:crypto/OpenSSL, context only — not a browser option) | — | — | 3475.2 | 0.288 |

The 8 MiB native-digest memory cap semantics are unchanged: files ≤ 8 MiB still buffer once and use `crypto.subtle.digest`; files > 8 MiB still stream incrementally, never buffering the file.

## 3. Digest equality (must hold exactly)

`bench/offload/results/digest-equality.json` — sizes **8 MiB**, **8 MiB+1**, **12 MiB+12345** versus `node:crypto` SHA-256:

- pristine noble incremental: equal (all sizes)
- hash-wasm in-process: equal
- hash-wasm in a worker: equal
- `createReceivedHashFast` fed in 64 KiB blocks (in-process and worker): equal (verify() accepted expected digest)

All 5 implementations × 3 sizes produced the exact same hex digest as OpenSSL; `DIGEST-EQUALITY OK`. Unit tests also cover 8 MiB+23 (noble path) — 24/24 pass. Independent verifier2 corroborated hash-wasm digests equal at 9 MiB and 64 MiB.

## 4. Bundle / build cost (production `npm run build`)

| artifact | size | gzip | when loaded |
|---|---|---|---|
| initial app bundle (`index-*.js`) | 33.71 kB | 13.01 kB | always (unchanged path) |
| lazy `index.esm-*.js` (hash-wasm for in-process >8 MiB path) | 18.01 kB | 6.87 kB | first >8 MiB hash without a worker |
| `hash-worker-*.js` (worker + inlined WASM) | 24.30 kB | — | first >8 MiB transfer when Worker is available |

- sha256-only tree-shaken WASM: 18,322 B minified / 7,002 B gzip (measured with esbuild metafile); the same payload appears in the worker chunk and the lazy main-thread chunk.
- No initial-bundle regression; both new chunks are demand-loaded only for >8 MiB transfers. `npm run build` passes and emits the worker chunk. New dependency: `hash-wasm@^4.13.0` (MIT).

## 5. Correctness / gates

- `npx tsc --noEmit` clean; `npx vitest run tests/unit` 24/24 pass; `npm run build` passes.
- Protocol/wire format untouched; `hashFile`/received-hash digests identical; auth/validation/limits untouched; ≤8 MiB behavior identical; Node/no-Worker environments fall back to in-process wasm then noble.

## 6. Implementation map (committed in 50a69f6)

- `src/client/crypto.ts:69` lazy hash-wasm factory + noble fallback; `:123` worker handshake/lifecycle; `:180` `hashFile` (worker for >8 MiB, else in-process); `:206` worker pre-hash; `:302` worker received-hash with 4 MiB in-flight cap + recycled transfer buffers; `:374` `createReceivedHashFast`.
- `src/client/hash-worker.ts` (new): module worker; init creates the streaming hash so every `push` is handled synchronously (block order preserved); supports `file` (sender pre-hash), `push`/`finish` (receive), `credit` backpressure with transferred buffer return.
- `src/client/session.ts:36` feature-detected worker spawn (`new Worker(new URL('./hash-worker.ts', import.meta.url), { type: 'module' })`); `:283` async `readyIfPossible` (worker hasher created before sending `ready`, re-entry guarded); `:382` awaited `hasher.update` for backpressure. Small (≤8 MiB) path unchanged.

## 7. Browser e2e status (GAP — not executed)

The 100 MiB Chromium A/B spec is written and runnable: `npx playwright test --config bench/offload/playwright.config.ts` (`bench/offload/browser.spec.ts`: worker path vs forced `Worker=undefined`, measures receive MB/s, receiver/sender main-thread long tasks, full SHA equality via `#verified-hash`, OPFS-saved spot checks, worker-chunk-loaded flag). **It was not run**: the clean Node re-run plus diagnosis of a Node worker-bench hang consumed the timebox. Browser numbers for worker-path throughput, per-transfer worker-startup cost, long-task elimination and realistic per-transfer memory remain unmeasured — these are the most important gaps to close before defaulting worker offload on.

## 8. Residual risks / caveats

1. **Unresolved Node worker-bench hang (reproducible — investigate before shipping worker offload default-on).** The clean re-run's `recv-worker-64m` child hung after `recv-main-64m`: ~41 s CPU then idle at 0% for >4 min, no RESULT (killed). A later short-rep smoke of the same scenario hung again (>3 min, killed), so the hang is reproducible in the Node harness (the very first high-load run did complete it once). A standalone repro (60 worker receive-hash lifecycles, 64 MiB each, 8.5 s, digest-checked) passes, so the trigger is in the full recv loop (decrypt + memory sink + worker) or in harness teardown, not in the hasher credit path alone. Root cause not identified within the timebox; treat as a release blocker for defaulting worker offload on until browser e2e and a targeted trace confirm it is Node-harness-specific. Code-recovery behaviour: if worker creation/handshake fails it falls back to in-process hashing, but a mid-transfer worker failure after blocks are only hashed inside the worker fails that transfer (user-retryable). Browser e2e must validate the real target.
2. **Worker startup cost.** One worker + WASM instantiation per >8 MiB transfer (~tens of ms; Node 64 MiB shows −27% wall vs in-process). For files 8–16 MiB the offload may be a net wall-clock loss; consider gating worker use at a higher threshold (e.g. ≥16 MiB) or keeping in-process wasm for sender pre-hash.
3. **Memory bounds.** Receive path adds a fixed 4 MiB in-flight cap + recycled 64 KiB buffers (≤64 per size class) + one worker WASM instance. No unbounded growth in code. Node bench peak RSS for the worker scenario (2.9 GiB in the high-load run) is a harness artifact of creating ~40 worker+64 MiB memory-sink lifecycles per 8 s; real per-transfer memory is unmeasured (browser e2e gap).
4. **Two copies of the WASM payload** (~18 kB) in worker chunk and lazy main chunk; acceptable, but could be shared if the worker path becomes the only >8 MiB path.
5. **hash-wasm is now a required build dependency** (`package.json` committed by Lead). Runtime falls back to noble if WASM fails, but Vite static resolution requires the package; `npm ci` on old lockfiles would fail.
6. **Shared-machine noise**: clean-run loadavg drifted (baseline numbers in the earlier run were 1.5–2.4× slower for identical code). Within-run A/B is valid; cross-run/absolute comparisons carry this uncertainty. Baseline/current scenario order was fixed (baseline first), so a monotonic load drop can bias candidate numbers upward — the clean-run deltas are consistent with the wasm microbench (1.65–1.68×), which makes bias unlikely to explain them.
7. **Sender pre-hash worker** measured slower than in-process wasm in Node (Blob clone); browsers clone Blob by reference so expected cheaper, but unverified (e2e gap).

## 9. Verdict

Ship **hash-wasm streaming for >8 MiB hashes** (both sender pre-hash and receiver verify): measured +64.7% sender pre-hash throughput, +68.4% receive throughput, −38% CPU/MiB, digests proven identical, ≤8 MiB path untouched, ~25 kB demand-loaded chunks only.

**Worker offload**: correct-by-construction and effective at the stated goal (main-thread CPU share 89% → ~19–25% during receive, sender pre-hash main thread ~1%), but browser e2e + the Node worker-bench hang must be resolved/verified first; recommend keeping the in-process wasm path as the fast default and worker offload as the UI-responsiveness path behind its feature-detection.
