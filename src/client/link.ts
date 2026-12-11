import { ROOM_CODE, type SignalResponse } from '../shared/protocol'
import { describeError, openSitesSignaling, openWebSocketSignaling, SIGNAL_ERRORS } from './signaling'

export { describeError } from './signaling'

type LinkEvents = {
  room(code: string): void
  paired(): void
  channel(channel: RTCDataChannel): void
  failed(message: string): void
}

export function openLink(code: string | undefined, signal: AbortSignal, events: LinkEvents) {
  const stun = import.meta.env.VITE_STUN_URL ?? 'stun:stun.l.google.com:19302'
  const peer = new RTCPeerConnection({ iceServers: stun ? [{ urls: stun }] : [] })
  const options = { signal }
  const pendingIce: RTCIceCandidateInit[] = []
  let paired = false
  let incoming = Promise.resolve()
  let disconnected: ReturnType<typeof setTimeout> | undefined

  // Sites prefers the Durable Object WebSocket push channel and transparently falls back to the
  // HTTP long-poll implementation inside openSitesSignaling when the socket cannot be established.
  const connectSignaling = import.meta.env.MODE === 'sites' ? openSitesSignaling : openWebSocketSignaling
  const signaling = connectSignaling(code, signal, {
    message(message) {
      incoming = incoming.then(() => onSignal(message)).catch((error: unknown) => {
        if (!signal.aborted) events.failed('协商失败 · ' + describeError(error))
      })
      return incoming
    },
    failed: events.failed,
  })

  function onChannel(channel: RTCDataChannel) {
    if (channel.readyState === 'open') signaling.stopPolling()
    else channel.addEventListener('open', signaling.stopPolling, { signal, once: true })
    events.channel(channel)
  }

  async function setRemote(description: RTCSessionDescriptionInit) {
    await peer.setRemoteDescription(description)
    for (const candidate of pendingIce.splice(0)) await peer.addIceCandidate(candidate)
  }

  async function onSignal(message: SignalResponse) {
    signal.throwIfAborted()
    switch (message.type) {
      case 'created':
        if (code || !ROOM_CODE.test(message.code)) throw new Error('信令服务器返回了无效房间码')
        events.room(message.code)
        break
      case 'paired':
        if (paired) throw new Error('房间已完成配对')
        paired = true
        events.paired()
        if (!code) {
          onChannel(peer.createDataChannel('encrypted-file-v1', { ordered: true }))
          const offer = await peer.createOffer()
          await peer.setLocalDescription(offer)
          signaling.send({ type: 'offer', sdp: offer.sdp! })
        }
        break
      case 'offer': {
        if (!code || !paired || peer.remoteDescription) throw new Error('收到非预期的 WebRTC offer')
        await setRemote({ type: 'offer', sdp: message.sdp })
        const answer = await peer.createAnswer()
        await peer.setLocalDescription(answer)
        signaling.send({ type: 'answer', sdp: answer.sdp! })
        break
      }
      case 'answer':
        if (code || !paired || peer.remoteDescription) throw new Error('收到非预期的 WebRTC answer')
        await setRemote({ type: 'answer', sdp: message.sdp })
        break
      case 'ice-candidate':
        if (peer.remoteDescription) await peer.addIceCandidate(message.candidate)
        else if (pendingIce.length < 128) pendingIce.push(message.candidate)
        else throw new Error('ICE 候选数量超限')
        break
      case 'peer-disconnected':
        events.failed('对端已断开连接')
        break
      case 'error':
        events.failed(SIGNAL_ERRORS[message.code] ?? '信令服务器返回未知错误')
        break
      default:
        throw new Error('信令服务器返回了无效消息')
    }
  }

  peer.addEventListener('icecandidate', ({ candidate }) => {
    if (candidate && !signal.aborted) {
      try {
        signaling.send({ type: 'ice-candidate', candidate: candidate.toJSON() })
      } catch (error) {
        events.failed(describeError(error))
      }
    }
  }, options)
  peer.addEventListener('datachannel', ({ channel }) => onChannel(channel), options)
  peer.addEventListener('connectionstatechange', () => {
    clearTimeout(disconnected)
    if (peer.connectionState === 'failed') {
      events.failed(peer.iceConnectionState === 'failed'
        ? '找不到可用的点对点路径。若在同一 Wi-Fi，请检查本地网络权限和设备隔离设置。'
        : '无法建立或维持点对点连接')
    }
    if (peer.connectionState === 'disconnected') {
      disconnected = setTimeout(() => events.failed('点对点连接已断开'), 5000)
    }
  }, options)

  return {
    messageLimit: () => Math.min(1024 * 1024, peer.sctp?.maxMessageSize || 65536),
    close() {
      clearTimeout(disconnected)
      peer.close()
      signaling.close()
    },
  }
}
