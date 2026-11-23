export const MEMORY_LIMIT_BYTES = 128 * 1024 * 1024

type SaveFilePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>
const picker = () => (window as Window & { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker

export const canSaveToDisk = () => typeof picker() === 'function'

export type Output = { kind: 'file' } | { kind: 'download'; blob: Blob }
export type Sink = {
  write(data: ArrayBuffer): Promise<void>
  finish(): Promise<Output>
  abort(): Promise<void>
}

export function safeFilename(name: string): string {
  const leaf = (name.split(/[\\/]/).at(-1) ?? '').replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
  return leaf.trim().replace(/\.+$/, '') || 'received.bin'
}

export async function openDiskSink(name: string): Promise<Sink> {
  const pick = picker()
  if (!pick) throw new Error('当前浏览器不支持直接保存到磁盘')
  const handle = await pick.call(window, { suggestedName: safeFilename(name) })
  const writer = await handle.createWritable()
  return {
    write: (data) => writer.write(data),
    async finish() {
      await writer.close()
      return { kind: 'file' }
    },
    abort: () => writer.abort(),
  }
}

export function openMemorySink(size: number): Sink {
  if (size > MEMORY_LIMIT_BYTES) throw new Error('文件超出 128 MiB 内存下载限制，请改用保存到磁盘')
  const pieces: ArrayBuffer[] = []
  return {
    async write(data) { pieces.push(data) },
    async finish() {
      const blob = new Blob(pieces, { type: 'application/octet-stream' })
      pieces.length = 0
      return { kind: 'download', blob }
    },
    async abort() { pieces.length = 0 },
  }
}
