// Node test entry: re-exports the target's crypto module and a worker_threads adapter with the
// browser Worker subset used by src/client/crypto.ts (message/error/terminate + transfer).
import { Worker } from 'node:worker_threads'
export { hashFile, createReceivedHashFast, createReceivedHash } from 'app:crypto'

export function spawnNodeWorker() {
  const worker = new Worker(new URL('./node-hash-worker.mjs', import.meta.url))
  worker.unref()
  return {
    postMessage(message, transfer) { try { worker.postMessage(message, transfer) } catch { /* terminated */ } },
    addEventListener(type, listener) {
      if (type === 'message') worker.on('message', (data) => listener({ data }))
      else worker.on('error', (error) => listener(error))
    },
    terminate() { void worker.terminate() },
  }
}

export function workerStats() {
  const live = process.getActiveResourcesInfo().filter((name) => name === 'Worker').length
  return { liveWorkers: live }
}
