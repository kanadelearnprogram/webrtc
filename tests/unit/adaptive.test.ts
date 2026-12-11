import { expect, it } from 'vitest'
import { AdaptiveChunkController } from '../../src/shared/math/adaptive'
import { LOW_WATERMARK, WINDOW_BLOCKS } from '../../src/shared/protocol'

it('固定高 RTT 且发送缓冲已排空时保留 8 块窗口', () => {
  let now = 0
  const controller = new AdaptiveChunkController(() => now)
  for (let sample = 0; sample < 4; sample++) {
    expect(controller.sample(270, 0)).toBe(WINDOW_BLOCKS)
    now += 500
  }
})

it('高 RTT 合并积压或连续积压时降窗，缓冲排空后逐步恢复', () => {
  let now = 0
  const controller = new AdaptiveChunkController(() => now)
  function sample(rtt: number, bufferedAmount = 0) {
    now += 250
    return controller.sample(rtt, bufferedAmount)
  }
  expect(controller.windowBlocks).toBe(WINDOW_BLOCKS)
  expect(sample(250, LOW_WATERMARK)).toBe(4)
  expect(sample(250, LOW_WATERMARK)).toBe(2)
  expect(sample(250, LOW_WATERMARK)).toBe(2)
  expect(sample(150, LOW_WATERMARK / 2 + 1)).toBe(2)
  expect(sample(250)).toBe(3)
  expect(sample(250)).toBe(4)
  expect(sample(40, LOW_WATERMARK)).toBe(4)
  expect(sample(40, LOW_WATERMARK)).toBe(2)
  expect(sample(40, LOW_WATERMARK / 2 + 1)).toBe(2)
  for (let count = 0; count < 20; count++) sample(40)
  expect(controller.windowBlocks).toBe(WINDOW_BLOCKS)
})

it('忽略非法的、过密的和时钟倒退的采样', () => {
  let now = 0
  const controller = new AdaptiveChunkController(() => now)
  expect(controller.sample(250, LOW_WATERMARK)).toBe(4)
  now = 100
  expect(controller.sample(250, LOW_WATERMARK)).toBe(4)
  now = -1
  expect(controller.sample(250, LOW_WATERMARK)).toBe(4)
  now = 250
  expect(controller.sample(-5, 0)).toBe(4)
  expect(controller.sample(Infinity, 0)).toBe(4)
  expect(controller.sample(250, NaN)).toBe(4)
  expect(controller.sample(250, -1)).toBe(4)
  expect(controller.sample(40, 0)).toBe(5)
})
