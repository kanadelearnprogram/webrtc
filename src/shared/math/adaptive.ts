import { LOW_WATERMARK, WINDOW_BLOCKS } from '../protocol'

const MIN_BLOCKS = 2
const MIN_SAMPLE_GAP_MS = 200

export class AdaptiveChunkController {
  private blocks = WINDOW_BLOCKS
  private lastSample = -Infinity
  private hadBacklog = false

  constructor(private readonly clock: () => number) {}

  get windowBlocks() {
    return this.blocks
  }

  sample(rttMs: number, bufferedAmount: number) {
    const now = this.clock()
    if (!Number.isFinite(now) || now < 0 || now - this.lastSample < MIN_SAMPLE_GAP_MS
      || !Number.isFinite(rttMs) || rttMs <= 0 || !Number.isSafeInteger(bufferedAmount) || bufferedAmount < 0) {
      return this.blocks
    }
    this.lastSample = now
    const hasBacklog = bufferedAmount >= LOW_WATERMARK
    if (hasBacklog && (rttMs >= 200 || this.hadBacklog)) {
      this.blocks = Math.max(MIN_BLOCKS, Math.floor(this.blocks / 2))
    } else if (bufferedAmount <= LOW_WATERMARK / 2) {
      this.blocks = Math.min(WINDOW_BLOCKS, this.blocks + 1)
    }
    this.hadBacklog = hasBacklog
    return this.blocks
  }
}
