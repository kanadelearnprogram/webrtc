const fs = require('node:fs')
const p = './bench/offload/results/raw-partial.json'
const partial = JSON.parse(fs.readFileSync(p, 'utf8'))
const run1Worker = {
  note: 'First orchestrated run (higher system load: baseline hash-file 212.2 MB/s and send 1041.5 MB/s, i.e. identical code ~1.5-2.4x slower than the clean re-run). This child completed normally; the orchestrator aborted afterwards because of a spawnSync maxBuffer bug that has since been fixed. Numbers are real measured reps from that run.',
  scenario: 'recv-worker-64m', mode: 'current',
  reps: [
    { bytes: 2684354560, wallMs: 8193.699166998267, cpuMs: 12180.073, mainCpuMs: 2142.299 },
    { bytes: 2751463424, wallMs: 8139.492750003934, cpuMs: 13391.725, mainCpuMs: 2572.668 },
    { bytes: 2684354560, wallMs: 8007.438000001013, cpuMs: 13769.579, mainCpuMs: 2865.855 },
  ],
  peak: { rss: 2905947424, heap: 13048120 },
  phasesMs: { decryptChunk: 607.286, 'hash.update': 713.039, 'sink.write': 4.502, verify: 93.597 },
  derived: { medianMBps: 319.7, medianCpuMsPerMiB: 5.104, medianMainCpuMsPerMiB: 0.98, medianMainShare: 0.192 },
}
const probe8m = {
  note: 'Single-process probe (bench/offload/quick-decision.mjs), 2 reps, 8 MiB and 64 MiB; decision input, not the full child-process protocol.',
  'native-subtle-8m': { MBps: 2488.0, cpuMsPerMiB: 0.402 },
  'noble-8m': { MBps: 308.8, cpuMsPerMiB: 3.239 },
  'hash-wasm-8m': { MBps: 522.7, cpuMsPerMiB: 1.913 },
  'node-crypto-64m': { MBps: 3475.2, cpuMsPerMiB: 0.288 },
  'noble-64m': { MBps: [307.7, 314.9], cpuMsPerMiB: [3.25, 3.176] },
  'hash-wasm-64m': { MBps: [524.4, 515.0], cpuMsPerMiB: [1.907, 1.942] },
}
const bundle = {
  measuredWith: 'npm run build (vite 6.4.6, production)',
  initialIndexJs: { bytes: 33710, gzipBytes: 13010 },
  lazyHashWasmChunk: { file: 'index.esm-*.js', bytes: 18010, gzipBytes: 6870 },
  hashWorkerChunk: { file: 'hash-worker-*.js', bytes: 24300 },
  sha256OnlyMinified: { bytes: 18322, gzipBytes: 7002 },
}
const out = { ...partial, run1: { 'recv-worker-64m': run1Worker }, probe: { eightMiBBackends: probe8m }, bundle, digestEquality: JSON.parse(fs.readFileSync('./bench/offload/results/digest-equality.json', 'utf8').replace(/\n?DIGEST-EQUALITY OK/, '')) }
fs.writeFileSync('./bench/offload/results/raw.json', JSON.stringify(out, null, 2))
console.log('raw.json written', fs.statSync('./bench/offload/results/raw.json').size, 'bytes')
