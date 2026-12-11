// Browser e2e for task-7 ④: >8MiB transfer through the new wasm/worker path vs forced main-thread.
// Measures receive throughput, main-thread long tasks and SHA-256 equality in Chromium.
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const MIB = 1024 ** 2
const SIZE_MIB = Number(process.env.BENCH_MIB || 100)
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')

function instrumentation() {
  const bench: any = { longTasks: [], status: [], transferStart: 0, successAt: 0, firstProgress: 0, firstValue: 0, last: 0, lastValue: 0, maxHeapBytes: 0, workers: [] }
  ;(window as any).__bench = bench
  const NativeWorker = window.Worker
  if (NativeWorker) {
    ;(window as any).Worker = function (url: string | URL, options?: WorkerOptions) {
      const entry: any = { url: String(url), messages: 0, errors: 0, constructedAt: performance.now() }
      bench.workers.push(entry)
      const worker = new NativeWorker(url, options)
      worker.addEventListener('message', () => { entry.messages++ })
      worker.addEventListener('error', () => { entry.errors++ })
      entry.ok = true
      return worker
    } as any
  }
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) bench.longTasks.push({ start: entry.startTime, duration: entry.duration })
    }).observe({ entryTypes: ['longtask'] })
  } catch {}
  let lastTick = performance.now()
  setInterval(() => {
    const status = document.querySelector('#status')?.textContent ?? ''
    const progress = document.querySelector('#progress') as HTMLProgressElement | null
    const now = performance.now()
    const lag = now - lastTick - 20
    if (lag > 4 && bench.transferStart && !bench.successAt) {
      bench.jitterTotalMs = (bench.jitterTotalMs || 0) + lag
      bench.jitterCount = (bench.jitterCount || 0) + 1
      bench.jitterMaxMs = Math.max(bench.jitterMaxMs || 0, lag)
    }
    lastTick = now
    if (bench.status[bench.status.length - 1] !== status) bench.status.push({ at: now, text: status })
    if (!bench.transferStart && /正在接收加密文件/.test(status)) bench.transferStart = now
    if (!bench.successAt && /校验通过，文件已保存|校验通过，已启动下载/.test(status)) bench.successAt = now
    const memory = (performance as any).memory
    if (memory && memory.usedJSHeapSize > bench.maxHeapBytes) bench.maxHeapBytes = memory.usedJSHeapSize
    if (progress) {
      const value = Number(progress.value)
      if (value > 0 && !bench.firstProgress) { bench.firstProgress = now; bench.firstValue = value }
      if (value > bench.lastValue) { bench.lastValue = value; bench.last = now }
    }
  }, 20)
}

function disableWorker() {
  Object.defineProperty(window, 'Worker', { configurable: true, value: undefined })
}

function savePicker() {
  Object.defineProperty(window, 'showSaveFilePicker', {
    configurable: true,
    value: async () => (await navigator.storage.getDirectory()).getFileHandle('received.bin', { create: true }),
  })
}

async function makeFile(mib: number) {
  const path = test.info().outputPath('bench-' + mib + 'mib.bin')
  await mkdir(dirname(path), { recursive: true })
  const expectedPieces: string[] = []
  const hash = createHash('sha256')
  const chunks: Buffer[] = []
  for (let i = 0; i < mib; i++) {
    const bytes = randomBytes(MIB)
    hash.update(bytes)
    expectedPieces.push(sha(bytes))
    chunks.push(bytes)
  }
  await writeFile(path, Buffer.concat(chunks))
  return { path, expected: hash.digest('hex'), expectedPieces, size: mib * MIB }
}

async function transfer(page: Page, mode: 'worker' | 'main', label: string) {
  test.setTimeout(300_000)
  const file = await makeFile(SIZE_MIB)
  const sender = page
  const receiver = await sender.context().newPage()
  await sender.addInitScript(instrumentation)
  await receiver.addInitScript(instrumentation)
  await receiver.addInitScript(savePicker)
  if (mode === 'main') {
    await sender.addInitScript(disableWorker)
    await receiver.addInitScript(disableWorker)
  }

  const senderCdp = await sender.context().newCDPSession(sender)
  await senderCdp.send('Performance.enable')
  const taskDuration = async (cdp: any) => {
    const { metrics } = await cdp.send('Performance.getMetrics')
    return (metrics.find((metric: any) => metric.name === 'TaskDuration')?.value ?? 0) * 1000
  }
  const senderStart = await (async () => { await sender.goto('/'); return sender.evaluate(() => performance.now()) })()
  const senderTaskBefore = await taskDuration(senderCdp)
  await sender.locator('#send-file').setInputFiles(file.path)
  await sender.getByRole('button', { name: '创建房间' }).click()
  const roomCode = sender.locator('#room-code')
  await expect(roomCode).toHaveText(/^[A-Z0-9]{6}$/, { timeout: 180_000 })
  const senderHashed = await sender.evaluate(() => performance.now())
  const senderTaskAfterHash = await taskDuration(senderCdp)
  const code = (await roomCode.textContent())!

  await receiver.goto('/')
  await receiver.locator('#join-code').fill(code)
  await receiver.getByRole('button', { name: '加入房间' }).click()
  await expect(receiver.getByRole('button', { name: '选择保存位置' })).toBeVisible({ timeout: 60_000 })
  const receiverCdp = await receiver.context().newCDPSession(receiver)
  await receiverCdp.send('Performance.enable')
  const receiverTaskBefore = await taskDuration(receiverCdp)
  await receiver.getByRole('button', { name: '选择保存位置' }).click()
  await expect(receiver.locator('#status')).toHaveText('校验通过，文件已保存', { timeout: 240_000 })
  const receiverTaskAfter = await taskDuration(receiverCdp)
  const receiverDone = await receiver.evaluate(() => performance.now())
  await expect(receiver.locator('#verified-hash')).toHaveText(file.expected)
  await expect(sender.locator('#status')).toHaveText('接收方已通过校验', { timeout: 60_000 })
  const senderDone = await sender.evaluate(() => performance.now())

  const receiverBench = await receiver.evaluate(() => (window as any).__bench)
  const senderBench = await sender.evaluate(() => (window as any).__bench)
  const receiverResources = await receiver.evaluate(() => performance.getEntriesByType('resource').map((entry: any) => entry.name))
  const senderResources = await sender.evaluate(() => performance.getEntriesByType('resource').map((entry: any) => entry.name))
  const saved = await receiver.evaluate(async (step) => {
    const root = await navigator.storage.getDirectory()
    const handle = await root.getFileHandle('received.bin')
    const savedFile = await handle.getFile()
    const picks: { at: number; digest: string }[] = []
    for (const at of [0, Math.floor(savedFile.size / 2), savedFile.size - step]) {
      const bytes = await savedFile.slice(at, at + step).arrayBuffer()
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      picks.push({ at, digest: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') })
    }
    return { size: savedFile.size, picks }
  }, MIB)

  const receiveMs = receiverBench.successAt && receiverBench.transferStart ? receiverBench.successAt - receiverBench.transferStart : NaN
  const progressMs = receiverBench.last - receiverBench.firstProgress
  const progressBytes = (receiverBench.lastValue - receiverBench.firstValue) * file.size
  const longTasks = receiverBench.longTasks.filter((t: any) => t.start >= (receiverBench.transferStart || 0) && t.start <= receiverBench.successAt)
  const longTaskTotal = longTasks.reduce((a: number, t: any) => a + t.duration, 0)
  const senderLongTasks = senderBench.longTasks.filter((t: any) => t.start >= senderStart && t.start <= senderHashed)
  const senderLongTaskTotal = senderLongTasks.reduce((a: number, t: any) => a + t.duration, 0)
  const throughput = file.size / MIB / (receiveMs / 1000)
  const progressThroughput = progressBytes / MIB / (progressMs / 1000)

  expect(saved.size).toBe(file.size)
  expect(saved.picks[0].digest).toBe(file.expectedPieces[0])
  expect(saved.picks[1].digest).toBe(file.expectedPieces[SIZE_MIB / 2])
  expect(saved.picks[2].digest).toBe(file.expectedPieces[SIZE_MIB - 1])

  const result = {
    label, mode, sizeMiB: SIZE_MIB,
    precisedHashMs: Number((senderHashed - senderStart).toFixed(1)),
    senderLongTaskTotalMs: Number(senderLongTaskTotal.toFixed(1)),
    senderLongTaskCount: senderLongTasks.length,
    receiveMs: Number(receiveMs.toFixed(1)),
    receiveMBps: Number(throughput.toFixed(1)),
    progressMBps: Number(progressThroughput.toFixed(1)),
    receiverLongTaskTotalMs: Number(longTaskTotal.toFixed(1)),
    receiverLongTaskCount: longTasks.length,
    receiverLongTaskMaxMs: Number(Math.max(0, ...longTasks.map((t: any) => t.duration)).toFixed(1)),
    receiverJitterCount: receiverBench.jitterCount || 0,
    receiverJitterTotalMs: Number((receiverBench.jitterTotalMs || 0).toFixed(1)),
    receiverJitterMaxMs: Number((receiverBench.jitterMaxMs || 0).toFixed(1)),
    totalWallMs: Number((senderDone - senderStart).toFixed(1)),
    sha256Verified: true,
    savedFileVerified: true,
    workerChunkLoadedReceiver: receiverBench.workers.some((w: any) => /hash-worker/.test(w.url)),
    workerChunkLoadedSender: senderBench.workers.some((w: any) => /hash-worker/.test(w.url)),
    receiverWorkers: receiverBench.workers,
    senderWorkers: senderBench.workers,
    receiverStatus: receiverBench.status,
    receiverScannedResources: receiverResources.filter((name: string) => /worker|hash/.test(name)).length,
    workerAvailable: await receiver.evaluate(() => typeof (window as any).Worker !== 'undefined'),
    senderMainTaskMsDuringHash: Number((senderTaskAfterHash - senderTaskBefore).toFixed(1)),
    receiverMainTaskMsDuringReceive: Number((receiverTaskAfter - receiverTaskBefore).toFixed(1)),
    receiverMaxJsHeapMiB: Number((receiverBench.maxHeapBytes / 1048576).toFixed(1)),
    senderMaxJsHeapMiB: Number((senderBench.maxHeapBytes / 1048576).toFixed(1)),
  }
  console.log('BENCH ' + JSON.stringify(result))
  test.info().attach('bench-' + label, { body: JSON.stringify(result, null, 2), contentType: 'application/json' })
  return result
}

test('100MiB browser transfer · worker offload path', async ({ page }) => {
  await transfer(page, 'worker', 'worker')
})

test('100MiB browser transfer · forced main-thread (Worker unavailable)', async ({ page }) => {
  await transfer(page, 'main', 'main-thread')
})
