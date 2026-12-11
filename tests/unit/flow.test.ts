import { describe, expect, it } from 'vitest'
import { SendWindow, waitForBuffer } from '../../src/client/flow'
import { AdaptiveChunkController } from '../../src/shared/math/adaptive'
import { BLOCK_BYTES, HIGH_WATERMARK, LOW_WATERMARK, TAG_BYTES, WINDOW_BLOCKS } from '../../src/shared/protocol'

class MockChannel extends EventTarget {
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  readyState = 'open' as const
  peak = 0
  sizes: number[] = []

  send(data: ArrayBuffer) {
    this.sizes.push(data.byteLength)
    this.bufferedAmount += data.byteLength
    this.peak = Math.max(this.peak, this.bufferedAmount)
  }

  drain() {
    const before = this.bufferedAmount
    this.bufferedAmount = 0
    if (before > this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'))
  }
}

const CHUNK = new ArrayBuffer(BLOCK_BYTES + TAG_BYTES)

describe('传输背压', () => {
  it('达到高水位后暂停，在 bufferedamountlow 事件后恢复', async () => {
    const channel = new MockChannel()
    channel.bufferedAmount = HIGH_WATERMARK
    const signal = new AbortController().signal
    let sent = false
    const operation = new SendWindow().send(channel, CHUNK, BLOCK_BYTES, signal).then(() => { sent = true })
    await Promise.resolve()
    expect(channel.bufferedAmountLowThreshold).toBe(LOW_WATERMARK)
    expect(sent).toBe(false)
    channel.drain()
    await operation
    expect(channel.sizes).toEqual([BLOCK_BYTES, TAG_BYTES])
  })

  it('接收窗口用完时仍等待确认，即使浏览器队列已经清空', async () => {
    const channel = new MockChannel()
    const flow = new SendWindow()
    const signal = new AbortController().signal
    for (let index = 0; index < WINDOW_BLOCKS; index++) await flow.send(channel, CHUNK, CHUNK.byteLength, signal)
    channel.drain()
    const blocked = flow.send(channel, CHUNK, CHUNK.byteLength, signal)
    await Promise.resolve()
    expect(flow.sent).toBe(WINDOW_BLOCKS)
    expect(() => flow.acknowledge(WINDOW_BLOCKS + 1)).toThrow('块确认')
    flow.acknowledge(1)
    await blocked
    expect(flow.sent).toBe(WINDOW_BLOCKS + 1)
  })

  it('取消会解除缓冲事件等待', async () => {
    const controller = new AbortController()
    const channel = new MockChannel()
    channel.bufferedAmount = HIGH_WATERMARK
    const operation = waitForBuffer(channel, CHUNK.byteLength, controller.signal)
    controller.abort(new Error('取消'))
    await expect(operation).rejects.toThrow('取消')
  })

  it('高 RTT 模拟带积压时，16 块全部发送，峰值下降 75%', async () => {
    async function simulate(limit: number) {
      const flow = new SendWindow()
      const channel = new MockChannel()
      const signal = new AbortController().signal
      flow.setLimit(limit)
      for (let index = 0; index < 16; index++) {
        if (!flow.hasCredit) {
          channel.drain()
          flow.acknowledge(flow.sent)
        }
        await flow.send(channel, CHUNK, CHUNK.byteLength, signal)
      }
      return { peak: channel.peak, sends: channel.sizes.length }
    }
    let now = 0
    const adaptive = new AdaptiveChunkController(() => now)
    adaptive.sample(250, LOW_WATERMARK)
    now += 250
    adaptive.sample(250, LOW_WATERMARK)
    const fixed = await simulate(WINDOW_BLOCKS)
    const tuned = await simulate(adaptive.windowBlocks)
    expect(fixed).toEqual({ peak: 524_416, sends: 16 })
    expect(tuned).toEqual({ peak: 131_104, sends: 16 })
    expect(1 - tuned.peak / fixed.peak).toBeCloseTo(0.75, 6)
  })

  it('窗口变小时等待在途块降至新窗口以下', async () => {
    const channel = new MockChannel()
    const flow = new SendWindow()
    const signal = new AbortController().signal
    for (let index = 0; index < WINDOW_BLOCKS; index++) await flow.send(channel, CHUNK, CHUNK.byteLength, signal)
    flow.setLimit(2)
    channel.drain()
    const blocked = flow.send(channel, CHUNK, CHUNK.byteLength, signal)
    flow.acknowledge(WINDOW_BLOCKS - 2)
    await Promise.resolve()
    expect(flow.sent).toBe(WINDOW_BLOCKS)
    flow.acknowledge(WINDOW_BLOCKS - 1)
    await blocked
    expect(flow.sent).toBe(WINDOW_BLOCKS + 1)
  })
})
