// Minimal ambient declarations for the Cloudflare Workers Durable Object / WebSocket
// hibernation surface used by src/server/room-do.ts. Kept local so the repository does not
// need @cloudflare/workers-types as a build-time dependency.
interface DurableObjectId { toString(): string }
interface DurableObjectStub { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> }
interface DurableObjectNamespace { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): DurableObjectStub }
interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean | void>
  deleteAll(): Promise<void>
  setAlarm(scheduledTime: number | Date): Promise<void>
  deleteAlarm(): Promise<void>
}
interface DurableObjectState {
  storage: DurableObjectStorage
  acceptWebSocket(ws: WebSocket, tags?: string[]): void
  getWebSockets(tag?: string): WebSocket[]
}
interface WebSocket {
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
}
interface ResponseInit { webSocket?: WebSocket }
declare const WebSocketPair: { new(): { 0: WebSocket; 1: WebSocket } }
