export const BLOCK_BYTES = 64 * 1024
export const TAG_BYTES = 16
export const MAX_BLOCKS = 2 ** 32
export const WINDOW_BLOCKS = 8
export const LOW_WATERMARK = 256 * 1024
export const HIGH_WATERMARK = WINDOW_BLOCKS * (BLOCK_BYTES + TAG_BYTES)
export const MAX_CONTROL_CHARS = 4096
export const ROOM_CODE = /^[A-Z0-9]{6}$/
export const ROOM_API = '/api/webrtc/rooms'
export const ROOM_TOKEN_HEADER = 'x-webrtc-room-token'

export type Relay =
  | { type: 'offer' | 'answer'; sdp: string }
  | { type: 'ice-candidate'; candidate: RTCIceCandidateInit }

export type SignalRequest = Relay | { type: 'create' } | { type: 'join'; code: string }
export type SignalError = 'room-full' | 'room-not-found' | 'invalid-message'
export type SignalResponse =
  | Relay
  | { type: 'created'; code: string }
  | { type: 'paired' | 'peer-disconnected' }
  | { type: 'error'; code: SignalError }

export type RoomMembership = { code: string; token: string }
export type SignalInbox = {
  paired: boolean
  closed: boolean
  messages: { seq: number; signal: Relay }[]
}

export type FileMeta = {
  type: 'meta'
  version: 1
  name: string
  size: number
  mime: string
  blocks: number
  blockBytes: number
  sha256: string
  nonce: string
  adaptive?: boolean
}

export type Control =
  | FileMeta
  | { type: 'key'; key: string }
  | { type: 'ready'; adaptive?: boolean }
  | { type: 'done' | 'cancel' | 'verified' }
  | { type: 'ping' | 'pong'; id: number }
  | { type: 'ack'; blocks: number }
  | { type: 'error'; message: string }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readSignalRequest(value: unknown): SignalRequest | undefined {
  if (!isRecord(value)) return
  switch (value.type) {
    case 'create':
      return { type: 'create' }
    case 'join':
      if (typeof value.code === 'string' && ROOM_CODE.test(value.code)) return { type: 'join', code: value.code }
      break
    case 'offer':
    case 'answer':
      if (typeof value.sdp === 'string' && value.sdp.length > 0 && value.sdp.length <= 64 * 1024) {
        return { type: value.type, sdp: value.sdp }
      }
      break
    case 'ice-candidate': {
      if (!isRecord(value.candidate)) break
      const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value.candidate
      if (typeof candidate === 'string' && candidate.length <= 4096
        && (sdpMid == null || (typeof sdpMid === 'string' && sdpMid.length <= 256))
        && (sdpMLineIndex == null || (typeof sdpMLineIndex === 'number'
          && Number.isInteger(sdpMLineIndex) && sdpMLineIndex >= 0 && sdpMLineIndex <= 65535))
        && (usernameFragment == null || (typeof usernameFragment === 'string' && usernameFragment.length <= 256))) {
        return { type: 'ice-candidate', candidate: { candidate, sdpMid, sdpMLineIndex, usernameFragment } }
      }
      break
    }
  }
}

export function isHex(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value)
}

export function blockCount(size: number, blockBytes = BLOCK_BYTES): number {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(blockBytes) || blockBytes <= 0) {
    throw new RangeError('文件大小或块大小无效')
  }
  return Math.ceil(size / blockBytes)
}

export function blockLength(size: number, index: number): number {
  return Math.min(BLOCK_BYTES, size - index * BLOCK_BYTES)
}

export function parseControl(text: string): Control {
  if (text.length > MAX_CONTROL_CHARS) throw new Error('控制消息过长')
  const value: unknown = JSON.parse(text)
  if (isRecord(value)) {
    switch (value.type) {
      case 'meta': {
        const { version, name, size, mime, blocks, blockBytes, sha256, nonce, adaptive } = value
        if (version === 1 && typeof name === 'string' && name.length > 0 && name.length <= 255
          && typeof size === 'number' && typeof mime === 'string' && mime.length <= 255
          && blockBytes === BLOCK_BYTES && typeof blocks === 'number'
          && blocks === blockCount(size, blockBytes) && blocks <= MAX_BLOCKS
          && isHex(sha256, 64) && isHex(nonce, 16) && (adaptive === undefined || typeof adaptive === 'boolean')) {
          return { type: 'meta', version, name, size, mime, blocks, blockBytes, sha256, nonce, adaptive }
        }
        break
      }
      case 'key':
        if (isHex(value.key, 64)) return { type: 'key', key: value.key }
        break
      case 'ack':
        if (typeof value.blocks === 'number' && Number.isSafeInteger(value.blocks)
          && value.blocks > 0 && value.blocks <= MAX_BLOCKS) return { type: 'ack', blocks: value.blocks }
        break
      case 'error':
        if (typeof value.message === 'string' && value.message.length <= 256) {
          return { type: 'error', message: value.message }
        }
        break
      case 'ready':
        if (value.adaptive === undefined || typeof value.adaptive === 'boolean') {
          return { type: 'ready', adaptive: value.adaptive }
        }
        break
      case 'ping':
      case 'pong':
        if (typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0) {
          return { type: value.type, id: value.id }
        }
        break
      case 'done':
      case 'cancel':
      case 'verified':
        return { type: value.type }
    }
  }
  throw new Error('无效的 DataChannel 控制消息')
}
