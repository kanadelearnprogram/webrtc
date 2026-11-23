import { expect, it } from 'vitest'
import { analyzeIvCapacity, birthdayCollisionProbability, estimateEta, estimateTransferPlan, instantaneousSpeed, securityEstimates } from '../../src/shared/math/model'

it('窗口模型涵盖空文件、单块、多块与不可行窗口', () => {
  const B = 65_536
  expect(estimateTransferPlan(0, B, 50, 0)).toEqual({
    feasible: true, blocksInBuffer: 0, throughputBps: 0, timeMs: 0,
  })
  expect(estimateTransferPlan(B, B, 50, B).timeMs).toBeCloseTo(50, 6)
  expect(estimateTransferPlan(B, B, 50, B - 1)).toEqual({
    feasible: false, blocksInBuffer: 0, throughputBps: 0, timeMs: Infinity,
  })
  const sample = estimateTransferPlan(100 * 1024 ** 2, B, 50, 4 * B)
  expect(sample.blocksInBuffer).toBe(4)
  expect(sample.throughputBps).toBeCloseTo(5_242_880, 6)
  expect(sample.timeMs).toBeCloseTo(20_000, 6)
  expect(() => estimateTransferPlan(1, 0, 1, 1)).toThrow(RangeError)
  expect(() => estimateTransferPlan(1, 1, 0, 1)).toThrow(RangeError)
  expect(() => estimateTransferPlan(-1, 1, 1, 1)).toThrow(RangeError)
  expect(() => estimateTransferPlan(1, 1, 1, -1)).toThrow(RangeError)
})

it('IV 容量精确，随机 nonce 的近似碰撞概率随样本数上升', () => {
  const report = analyzeIvCapacity()
  expect(report.maxBlocks).toBe(4_294_967_296)
  expect(report.maxFileBytes).toBe(281_474_976_710_656)
  expect(report.collisionProbability(0)).toBe(0)
  expect(report.collisionProbability(1)).toBe(0)
  const low = report.collisionProbability(1000)
  const high = report.collisionProbability(1_000_000)
  expect(low * 1e14).toBeCloseTo(2.70779492578, 6)
  expect(high * 1e8).toBeCloseTo(2.71050268397, 6)
  expect(high).toBeGreaterThan(low)
  expect(() => report.collisionProbability(-2)).toThrow(RangeError)
})

it('认证与 SHA-256 的数量级', () => {
  const security = securityEstimates(65_536)
  expect(security.ghashBlocks).toBe(4097)
  expect(security.tagGuess * 1e39).toBeCloseTo(2.938735877, 6)
  expect(security.targetedForgeryScale * 1e35).toBeCloseTo(1.204000089, 6)
  expect(security.sha256FixedDigestChance * 1e78).toBeCloseTo(8.636168555, 6)
  expect(birthdayCollisionProbability(2, 256)).toBe(security.sha256FixedDigestChance)
  expect(() => birthdayCollisionProbability(2 ** 128, 256)).toThrow(RangeError)
})

it('ETA 使用 EMA 平滑，并处理静止、溢出和完成', () => {
  const instant = instantaneousSpeed(60, 200)
  expect(instant).toBeCloseTo(300, 6)
  expect(() => instantaneousSpeed(60, 0)).toThrow(RangeError)
  const sample = estimateEta(1000, 200, 100, instant)
  expect(sample.speedBps).toBeCloseTo(140, 6)
  expect(sample.etaSeconds).toBeCloseTo(800 / 140, 6)
  let speed = 0
  for (let i = 0; i < 100; i++) speed = estimateEta(1000, 0, speed, 300).speedBps
  expect(speed).toBeCloseTo(300, 6)
  expect(estimateEta(1000, 0, 0, 0).etaSeconds).toBe(Infinity)
  expect(estimateEta(1000, 1000, 0, 0).etaSeconds).toBe(0)
  expect(estimateEta(1000, 1001, 0, 0).etaSeconds).toBe(0)
  expect(() => estimateEta(1000, 1, 0, 0, 1)).toThrow(RangeError)
})
