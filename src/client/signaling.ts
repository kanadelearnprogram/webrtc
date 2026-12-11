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
  // Sharded deployments route joiners to the worker that owns the room. The parameter is
  // harmless for single-process servers (they accept '/signal?room=...') and omitted for create.
  if (code) url.searchParams.set('room', code)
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

// Long-poll / polling loop over the Sites HTTP signalling API. Also used as the fallback path
// for the push (Durable Object WebSocket) client when the socket cannot be established.
function startHttpPolling(member: RoomMembership, signal: AbortSignal, events: SignalEvents): Signaling {
  const pollAbort = new AbortController()
  const pollSignal = AbortSignal.any([signal, pollAbort.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  let paired = false
  let cursor = 0
  let outgoing = Promise.resolve()

  const PULL_INTERVAL_MS = 700
  const LONG_POLL_WAIT_MS = 10_000
  let longPoll = true

  async function request<T>(path: string, method: 'POST' | 'GET', operation: AbortSignal, message?: Relay, timeoutMs = 8000): Promise<T> {
    const headers = new Headers()
    if (method === 'POST') headers.set('Content-Type', 'application/json')
    if (member) headers.set(ROOM_TOKEN_HEADER, member.token)
    const response = await fetch(path, {
      method, headers, signal: AbortSignal.any([operation, AbortSignal.timeout(timeoutMs)]),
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
      // Fast negotiation: hold the inbox request open (`wait`) and re-poll immediately, so
      // create->paired->offer->answer is no longer quantized by the 700 ms polling cadence.
      let path = roomPath() + '/signals?after=' + cursor
      let wait = 0
      if (longPoll) {
        wait = LONG_POLL_WAIT_MS
        path += '&wait=' + wait
        if (paired) path += '&paired=1'
      }
      const requestedAt = performance.now()
      const inbox = await request<SignalInbox>(path, 'GET', pollSignal, undefined, wait ? wait + 8000 : 8000)
      const elapsed = performance.now() - requestedAt
      if (pollSignal.aborted) return
      const pairing = inbox.paired && !paired
      // A wait-aware server answers an unchanged inbox after ~wait ms. An empty unchanged inbox
      // returned much sooner means the server ignored `wait` (older deployment): fall back to the
      // v1 700 ms cadence, still correct, just slower.
      if (longPoll && !inbox.closed && inbox.messages.length === 0 && !pairing
        && elapsed < Math.min(2_000, wait / 2)) longPoll = false
      if (inbox.closed) {
        await events.message({ type: 'peer-disconnected' })
        return
      }
      if (pairing) {
        paired = true
        await events.message({ type: 'paired' })
      }
      for (const { seq, signal: relay } of inbox.messages) {
        if (pollSignal.aborted) return
        await events.message(relay)
        cursor = seq
      }
      if (!pollSignal.aborted) timer = setTimeout(() => { timer = undefined; void poll() },
        longPoll ? 0 : inbox.messages.length === 32 ? 0 : PULL_INTERVAL_MS)
    } catch (error) {
      if (!pollSignal.aborted) failed(error)
    }
  }

  function stopPolling() {
    pollAbort.abort()
    clearTimeout(timer)
  }

  void poll()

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
      void fetch(roomPath() + '/leave', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [ROOM_TOKEN_HEADER]: member.token },
        keepalive: true,
      }).catch(() => {})
    },
  }
}

export function openHttpSignaling(code: string | undefined, signal: AbortSignal, events: SignalEvents, existing?: RoomMembership): Signaling {
  // `existing` skips create/join: the push client already owns a membership and only falls back
  // to polling for the rest of the negotiation window.
  if (existing) {
    if (!code) throw new Error('还未加入房间')
    return startHttpPolling(existing, signal, events)
  }
  const pollAbort = new AbortController()
  const pollSignal = AbortSignal.any([signal, pollAbort.signal])
  let inner: Signaling | undefined
  let member: RoomMembership | undefined

  async function request<T>(path: string, method: 'POST' | 'GET', operation: AbortSignal): Promise<T> {
    const headers = new Headers()
    if (method === 'POST') headers.set('Content-Type', 'application/json')
    const response = await fetch(path, {
      method, headers, signal: AbortSignal.any([operation, AbortSignal.timeout(8000)]), cache: 'no-store',
    })
    if (!response.ok) {
      const problem = await response.json().catch(() => null) as { code?: string } | null
      throw new Error((problem?.code && SIGNAL_ERRORS[problem.code]) || '无法连接信令服务器')
    }
    return await response.json() as T
  }

  function failed(error: unknown) {
    if (!signal.aborted) events.failed(describeError(error))
  }

  void (async () => {
    member = await request<RoomMembership>(code ? ROOM_API + '/' + code + '/join' : ROOM_API, 'POST', pollSignal)
    if (pollSignal.aborted) return
    if (!code) await events.message({ type: 'created', code: member.code })
    inner = startHttpPolling(member, pollSignal, events)
  })().catch(failed)

  return {
    send(message) {
      if (inner) inner.send(message)
    },
    stopPolling() {
      inner?.stopPolling()
      pollAbort.abort()
    },
    close() {
      inner?.stopPolling()
      pollAbort.abort()
      if (member) {
        void fetch(ROOM_API + '/' + member.code + '/leave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [ROOM_TOKEN_HEADER]: member.token },
          keepalive: true,
        }).catch(() => {})
      }
    },
  }
}

// Sites push signalling: create/join still use HTTP+D1 for membership/tokens, then both members
// upgrade to the room Durable Object WebSocket. Relay and paired/disconnected events are pushed
// immediately, so negotiation is no longer quantized by any polling interval. If the socket fails
// before pairing (older deployment, DO unavailable, blocked upgrade) the client transparently
// continues on the round-2 HTTP long-poll path with the membership it already holds.
export function openSitesSignaling(code: string | undefined, signal: AbortSignal, events: SignalEvents): Signaling {
  const WS_CONNECT_TIMEOUT_MS = 1500
  let member: RoomMembership | undefined
  let socket: WebSocket | undefined
  let fallback: Signaling | undefined
  let fallbackStarted = false
  let opened = false
  let paired = false
  let timed: ReturnType<typeof setTimeout> | undefined

  function failed(error: unknown) {
    if (!signal.aborted) events.failed(describeError(error))
  }

  function startFallback() {
    if (fallbackStarted || !member || signal.aborted || paired) return
    fallbackStarted = true
    clearTimeout(timed)
    try { socket?.close() } catch { /* already closed */ }
    fallback = startHttpPolling(member, signal, events)
  }

  async function request<T>(path: string, method: 'POST' | 'GET'): Promise<T> {
    const headers = new Headers()
    if (method === 'POST') headers.set('Content-Type', 'application/json')
    const response = await fetch(path, {
      method, headers, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), cache: 'no-store',
    })
    if (!response.ok) {
      const problem = await response.json().catch(() => null) as { code?: string } | null
      throw new Error((problem?.code && SIGNAL_ERRORS[problem.code]) || '无法连接信令服务器')
    }
    return await response.json() as T
  }

  function connectSocket() {
    if (!member || signal.aborted) return
    const url = new URL(ROOM_API + '/' + member.code + '/ws?token=' + encodeURIComponent(member.token), location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    try {
      socket = new WebSocket(url)
    } catch {
      startFallback()
      return
    }
    // If the upgrade is not answered quickly (older deployment may not have the DO route),
    // continue on long-poll rather than stalling the handshake.
    timed = setTimeout(startFallback, WS_CONNECT_TIMEOUT_MS)
    socket.addEventListener('open', () => {
      opened = true
      clearTimeout(timed)
    }, { signal })
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data)) as SignalResponse
        if (message.type === 'paired') paired = true
        void events.message(message)
      } catch {
        events.failed('信令服务器返回了无效消息')
      }
    }, { signal })
    socket.addEventListener('error', () => {
      if (!paired) startFallback()
      else failed('无法连接信令服务器')
    }, { signal })
    socket.addEventListener('close', () => {
      if (fallbackStarted || signal.aborted) return
      if (!paired) startFallback()
      else failed('信令连接已断开')
    }, { signal })
  }

  void (async () => {
    member = await request<RoomMembership>(code ? ROOM_API + '/' + code + '/join' : ROOM_API, 'POST')
    if (signal.aborted) return
    if (!code) await events.message({ type: 'created', code: member.code })
    connectSocket()
  })().catch(failed)

  signal.addEventListener('abort', () => {
    clearTimeout(timed)
    try { socket?.close() } catch { /* already closed */ }
  }, { once: true })

  return {
    send(message) {
      if (fallback) { fallback.send(message); return }
      if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('信令连接不可用')
      socket.send(JSON.stringify(message))
    },
    stopPolling() {
      // Push sockets stay open (they also carry peer-disconnected); nothing to poll here.
      fallback?.stopPolling()
    },
    close() {
      clearTimeout(timed)
      try { socket?.close() } catch { /* already closed */ }
      if (fallback) { fallback.close(); return }
      if (member) {
        void fetch(ROOM_API + '/' + member.code + '/leave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [ROOM_TOKEN_HEADER]: member.token },
          keepalive: true,
        }).catch(() => {})
      }
    },
  }
}
