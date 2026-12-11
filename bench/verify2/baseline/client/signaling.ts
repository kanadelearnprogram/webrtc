import {
  ROOM_API, ROOM_TOKEN_HEADER, type Relay, type RoomMembership, type SignalInbox, type SignalResponse,
} from '../shared/protocol'

type SignalEvents = {
  message(message: SignalResponse): Promise<void>
  failed(message: string): void
}

type Signaling = {
  send(message: Relay): void
  stopPolling(): void
  close(): void
}

export const SIGNAL_ERRORS: Readonly<Record<string, string>> = {
  'room-full': '房间已满',
  'room-not-found': '房间不存在或已失效',
  'invalid-message': '信令服务器拒绝了无效消息',
  'unauthorized': '房间成员凭据无效，请重新加入',
  'signaling-unavailable': '信令服务暂不可用，请重试',
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function openWebSocketSignaling(code: string | undefined, signal: AbortSignal, events: SignalEvents): Signaling {
  const url = new URL('/signal', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url)
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify(code ? { type: 'join', code } : { type: 'create' }))
  }, { signal })
  socket.addEventListener('message', (event) => {
    try {
      void events.message(JSON.parse(event.data) as SignalResponse)
    } catch {
      events.failed('信令服务器返回了无效消息')
    }
  }, { signal })
  socket.addEventListener('error', () => events.failed('无法连接信令服务器'), { signal })
  socket.addEventListener('close', () => events.failed('信令连接已断开'), { signal })
  return {
    send(message) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error('信令连接不可用')
      socket.send(JSON.stringify(message))
    },
    stopPolling() {},
    close: () => socket.close(),
  }
}

export function openHttpSignaling(code: string | undefined, signal: AbortSignal, events: SignalEvents): Signaling {
  const pollAbort = new AbortController()
  const pollSignal = AbortSignal.any([signal, pollAbort.signal])
  let member: RoomMembership | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let paired = false
  let cursor = 0
  let outgoing = Promise.resolve()

  async function request<T>(path: string, method: 'POST' | 'GET', operation: AbortSignal, message?: Relay): Promise<T> {
    const headers = new Headers()
    if (method === 'POST') headers.set('Content-Type', 'application/json')
    if (member) headers.set(ROOM_TOKEN_HEADER, member.token)
    const response = await fetch(path, {
      method, headers, signal: AbortSignal.any([operation, AbortSignal.timeout(8000)]),
      body: message ? JSON.stringify(message) : undefined,
      cache: 'no-store',
    })
    if (!response.ok) {
      const problem = await response.json().catch(() => null) as { code?: string } | null
      throw new Error((problem?.code && SIGNAL_ERRORS[problem.code]) || '无法连接信令服务器')
    }
    return await response.json() as T
  }

  function roomPath() {
    if (!member) throw new Error('还未加入房间')
    return ROOM_API + '/' + member.code
  }

  function failed(error: unknown) {
    if (!signal.aborted) events.failed(describeError(error))
  }

  async function poll() {
    if (pollSignal.aborted) return
    try {
      const inbox = await request<SignalInbox>(roomPath() + '/signals?after=' + cursor, 'GET', pollSignal)
      if (pollSignal.aborted) return
      if (inbox.closed) {
        await events.message({ type: 'peer-disconnected' })
        return
      }
      if (inbox.paired && !paired) {
        paired = true
        await events.message({ type: 'paired' })
      }
      for (const { seq, signal: relay } of inbox.messages) {
        if (pollSignal.aborted) return
        await events.message(relay)
        cursor = seq
      }
      if (!pollSignal.aborted) timer = setTimeout(() => void poll(), inbox.messages.length === 32 ? 0 : 700)
    } catch (error) {
      if (!pollSignal.aborted) failed(error)
    }
  }

  function stopPolling() {
    pollAbort.abort()
    clearTimeout(timer)
  }

  void (async () => {
    member = await request<RoomMembership>(code ? ROOM_API + '/' + code + '/join' : ROOM_API, 'POST', signal)
    if (signal.aborted) return
    if (!code) await events.message({ type: 'created', code: member.code })
    await poll()
  })().catch(failed)

  return {
    send(message) {
      outgoing = outgoing.then(async () => {
        if (pollSignal.aborted) return
        await request(roomPath() + '/signals', 'POST', pollSignal, message)
      }).catch((error: unknown) => {
        if (!pollSignal.aborted) failed(error)
      })
    },
    stopPolling,
    close() {
      stopPolling()
      if (member) {
        void fetch(roomPath() + '/leave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [ROOM_TOKEN_HEADER]: member.token },
          keepalive: true,
        }).catch(() => {})
      }
    },
  }
}
