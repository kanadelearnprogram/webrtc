import { BLOCK_BYTES, MAX_BLOCKS } from '../protocol'

export function estimateTransferPlan(size: number, blockBytes: number, rttMs: number, threshold: number) {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(blockBytes) || blockBytes <= 0
    || !Number.isFinite(rttMs) || rttMs <= 0 || !Number.isSafeInteger(threshold) || threshold < 0) {
    throw new RangeError('文件大小、块大小、RTT 或阈值无效')
  }
  const blocksInBuffer = Math.floor(threshold / blockBytes)
  const feasible = blocksInBuffer > 0 || size === 0
  const throughputBps = (blocksInBuffer * blockBytes / rttMs) * 1000
  const timeMs = size === 0 ? 0 : feasible ? (size / (blocksInBuffer * blockBytes)) * rttMs : Infinity
  return { feasible, blocksInBuffer, throughputBps, timeMs }
}

export function birthdayCollisionProbability(samples: number, bits: number): number {
  if (!Number.isSafeInteger(samples) || samples < 0 || !Number.isInteger(bits) || bits < 1 || bits > 256) {
    throw new RangeError('样本数或位数无效')
  }
  return -Math.expm1(-(samples * (samples - 1)) / 2 ** (bits + 1)) || 0
}

export function analyzeIvCapacity() {
  return {
    maxBlocks: MAX_BLOCKS,
    maxFileBytes: MAX_BLOCKS * BLOCK_BYTES,
    collisionProbability: (transfers: number) => birthdayCollisionProbability(transfers, 64),
  }
}

export function securityEstimates(ciphertextBytes: number) {
  if (!Number.isSafeInteger(ciphertextBytes) || ciphertextBytes < 0 || ciphertextBytes > BLOCK_BYTES) {
    throw new RangeError('密文大小超出单块正文范围')
  }
  const ghashBlocks = Math.ceil(ciphertextBytes / 16) + 1
  return {
    ghashBlocks,
    tagGuess: 2 ** -128,
    targetedForgeryScale: ghashBlocks * 2 ** -128,
    sha256FixedDigestChance: 2 ** -256,
  }
}

export function instantaneousSpeed(deltaBytes: number, deltaMs: number): number {
  if (!Number.isFinite(deltaBytes) || deltaBytes < 0 || !Number.isFinite(deltaMs) || deltaMs <= 0) {
    throw new RangeError('采样的字节差或时间间隔无效')
  }
  return 1000 * deltaBytes / deltaMs
}

export function estimateEta(size: number, received: number, previousBps: number, instantBps: number, alpha = 0.8) {
  if (![size, received, previousBps, instantBps, alpha].every(Number.isFinite)
    || size < 0 || received < 0 || previousBps < 0 || instantBps < 0 || alpha < 0 || alpha >= 1) {
    throw new RangeError('进度、速度或平滑参数无效')
  }
  const speedBps = alpha * previousBps + (1 - alpha) * instantBps
  const remaining = Math.max(0, size - received)
  return { speedBps, etaSeconds: remaining === 0 ? 0 : speedBps > 0 ? remaining / speedBps : Infinity }
}
