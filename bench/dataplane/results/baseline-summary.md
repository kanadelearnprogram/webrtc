# Data-plane CPU bench - baseline (pristine src)

- when: 2026-12-10T16:25:03.162Z -> 2026-12-10T16:27:37.097Z; node v26.10.0; branch undefined
- protocol: warmup 2000ms + 3x8000ms reps median, each scenario own child process; mock DataChannel drains instantly (CPU ceiling, no network)
- note: aes-dec/recv-pipeline/recv-partial used warmup 1000ms + 3x3000ms reps (time freeze); conditions shared 12-core Mac, loadavg before 4.71/2.95/2.21

| scenario | median MB/s | CPU ms/MiB | ops/s | peak RSS/heap MiB |
|---|---|---|---|---|
| hash-native-1m | 2425.62 | 0.558 | 2426 | 145.5/8.1 |
| hash-noble-64m | 264.77 | 3.812 | 4 | 289.5/6.9 |
| aes-enc | 2177.84 | 0.500 | 34845 | 159.8/11.4 |
| aes-dec | 2467.21 | 0.469 | 39475 | 121.1/12.0 |
| send-pipeline | 1368.69 | 0.810 | 21 | 256.9/9.5 |
| recv-pipeline | 233.83 | 4.375 | 4 | 539.2/12.8 |
| recv-partial | 228.96 | 4.565 | 4 | 362.8/8.9 |

## Phase breakdown (us/MiB, replica instrumentation)

- **hash-native-1m**: read.arrayBuffer=40.3, subtle.digest=405.6, toHex=3.1
- **hash-noble-64m**: slice.arrayBuffer=63.7, noble.update=4075.3, digest+toHex=0.3
- **aes-enc**: deriveIv=11.3, subtle.encrypt=581.2
- **aes-dec**: deriveIv=20.8, subtle.decrypt=953.4
- **send-pipeline**: slice+arrayBuffer=102.0, encryptChunk=541.4, flow.send=5.4, drain+ack=1.3
- **recv-pipeline**: decryptChunk=776.7, hash.update=4917.7, sink.write=4.3, ack.send=4.2, verify=0.4
- **recv-partial**: fragment.slice=93.1, partial.alloc=38.8, partial.copy=22.5, decryptChunk=784.7, hash.update=5094.4, sink.write=5.4, ack.send=4.0, verify=0.4

## CPU profile top self-time (--cpu-prof, loaded run, 7 scenarios x ~1.5s, total 3359ms samples)

| # | function | self % |
|---|---|---|
| 1 | process @ bench/dataplane/.build/bench-entry.mjs:272 | 48.41 |
| 2 | (idle) @ : | 39.03 |
| 3 | randomBytes @ bench/dataplane/.build/bench-entry.mjs:498 | 2.81 |
| 4 | (garbage collector) @ : | 2.54 |
| 5 | (anon) @ node:internal/crypto/hash:275 | 1.39 |
| 6 | readNext @ node:internal/blob:438 | 1.24 |
| 7 | update @ bench/dataplane/.build/bench-entry.mjs:90 | 1.23 |
| 8 | concat @ : | 0.97 |
| 9 | Chi @ bench/dataplane/.build/bench-entry.mjs:70 | 0.4 |
| 10 | Maj @ bench/dataplane/.build/bench-entry.mjs:73 | 0.4 |
| 11 | rotr @ bench/dataplane/.build/bench-entry.mjs:32 | 0.23 |
| 12 | (anon) @ node:internal/blob:439 | 0.18 |

## Correction: GC count tooling gap
`node --trace-gc` output in Node 26 goes to **stdout** (verified: 5 Scavenge lines in a 0.7s run), but the orchestrator parsed stderr and kept only the `RESULT` line from stdout, so the GC events column above is 0 by tooling omission, not because no GC occurred. GC time is still evidenced by the CPU profile (`garbage collector` 2.54% self-time). Fix: parse stdout lines matching `ms: (Scavenge|Mark-Compact|...)`, pause = first number in `X / Y ms`.
