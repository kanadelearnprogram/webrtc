import { HIGH_WATERMARK, LOW_WATERMARK, WINDOW_BLOCKS } from '../shared/protocol'

function waitForEvent(target: EventTarget, name: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    function cleanup() {
      target.removeEventListener(name, ready)
      signal.removeEventListener('abort', aborted)
    }
    function ready() {
      cleanup()
      resolve()
    }
    function aborted() {
      cleanup()
      reject(signal.reason)
    }
    target.addEventListener(name, ready, { once: true })
    signal.addEventListener('abort', aborted, { once: true })
  })
}

type ChannelBuffer = EventTarget & {
  bufferedAmount: number
  bufferedAmountLowThreshold: number
  readyState: RTCDataChannelState
  send(data: ArrayBuffer): void
}

export async function waitForBuffer(channel: ChannelBuffer, bytes: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > HIGH_WATERMARK - LOW_WATERMARK) {
    throw new RangeError('块长度超出发送缓冲区容量')
  }
  channel.bufferedAmountLowThreshold = LOW_WATERMARK
  while (channel.readyState === 'open' && channel.bufferedAmount + bytes > HIGH_WATERMARK) {
    await waitForEvent(channel, 'bufferedamountlow', signal)
  }
  signal.throwIfAborted()
  if (channel.readyState !== 'open') throw new Error('传输通道已关闭')
}

export class SendWindow extends EventTarget {
  sent = 0
  acked = 0
  private limit = WINDOW_BLOCKS

  get hasCredit() {
    return this.sent - this.acked < this.limit
  }

  setLimit(blocks: number) {
    if (!Number.isInteger(blocks) || blocks < 1 || blocks > WINDOW_BLOCKS) throw new RangeError('无效的发送窗口')
    this.limit = blocks
    this.dispatchEvent(new Event('credit'))
  }

  acknowledge(blocks: number) {
    if (!Number.isInteger(blocks) || blocks <= this.acked || blocks > this.sent) throw new Error('无效的块确认')
    this.acked = blocks
    this.dispatchEvent(new Event('credit'))
  }

  async send(channel: ChannelBuffer, data: ArrayBuffer, messageLimit: number, signal: AbortSignal) {
    // Only the file sender calls this method, with one block in flight in the send loop.
    if (!Number.isInteger(messageLimit) || messageLimit < 1) throw new RangeError('无效的 SCTP 消息大小')
    while (true) {
      signal.throwIfAborted()
      if (!this.hasCredit) await waitForEvent(this, 'credit', signal)
      else {
        await waitForBuffer(channel, data.byteLength, signal)
        if (this.hasCredit && channel.bufferedAmount + data.byteLength <= HIGH_WATERMARK) break
      }
    }
    signal.throwIfAborted()
    for (let offset = 0; offset < data.byteLength; offset += messageLimit) {
      channel.send(data.byteLength <= messageLimit ? data : data.slice(offset, offset + messageLimit))
    }
    this.sent++
  }
}
