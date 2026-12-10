import './style.css'
import { ROOM_CODE } from '../shared/protocol'
import { TransferSession } from './session'
import { canSaveToDisk, safeFilename } from './storage'

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error('缺少界面元素 ' + id)
  return node as T
}

const sendForm = element<HTMLFormElement>('send-form')
const receiveForm = element<HTMLFormElement>('receive-form')
const files = element<HTMLInputElement>('send-file')
const fileSelection = element<HTMLOutputElement>('file-selection')
const roomInput = element<HTMLInputElement>('join-code')
const memoryOption = element<HTMLInputElement>('memory-download')
const adaptiveOption = element<HTMLInputElement>('adaptive')
const status = element('status')
const transfer = element('transfer')
const roomPanel = element('room-panel')
const roomCode = element<HTMLOutputElement>('room-code')
const copyButton = element<HTMLButtonElement>('copy-code')
const picker = element<HTMLButtonElement>('pick-location')
const cancel = element<HTMLButtonElement>('cancel')
const storageError = element('storage-error')
const download = element<HTMLAnchorElement>('download')
const progress = element<HTMLProgressElement>('progress')
const metrics = element('metrics')
const metadata = element('metadata')
const bufferRow = element('buffer-row')
const peak = element<HTMLOutputElement>('buffer-peak')
const windowRow = element('window-row')
const windowSize = element<HTMLOutputElement>('window-size')
const hashRow = element('hash-row')
const hashValue = element<HTMLOutputElement>('verified-hash')
const formControls = document.querySelectorAll<HTMLInputElement | HTMLButtonElement>('form input, form button, #adaptive')
let running = false
let session: TransferSession | undefined
let downloadUrl: string | undefined

const supported = window.isSecureContext && Boolean(window.crypto?.subtle) && typeof window.RTCPeerConnection === 'function'
const diskSupported = supported && canSaveToDisk()
memoryOption.checked = !diskSupported
adaptiveOption.checked = import.meta.env.VITE_ADAPTIVE !== '0'
function lockForms(locked: boolean) {
  for (const control of formControls) control.disabled = locked
  if (!diskSupported) memoryOption.disabled = true
}
if (!supported) {
  const unsupported = element('unsupported')
  unsupported.textContent = '此页面需要支持 WebRTC 和 WebCrypto 的浏览器。请使用 Chrome 并从 localhost 或 HTTPS 打开。'
  unsupported.hidden = false
}
lockForms(!supported)

function units(bytes: number): string {
  if (bytes < 1024) return bytes.toFixed(0) + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / 1024 ** 2).toFixed(2) + ' MiB'
}

function reportFileSelection() {
  const file = files.files?.[0]
  fileSelection.value = file
    ? '已选文件：' + file.name + ' · ' + units(file.size)
    : '未收到文件，请重新选择。'
}

function releaseDownload() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl)
  downloadUrl = undefined
  download.removeAttribute('href')
  download.hidden = true
}

function start(file?: File, code?: string) {
  if (running || !supported) return
  const memoryDownload = memoryOption.checked
  const allowAdaptive = adaptiveOption.checked
  running = true
  lockForms(true)
  releaseDownload()
  roomPanel.hidden = metadata.hidden = metrics.hidden = bufferRow.hidden = hashRow.hidden = storageError.hidden = true
  windowRow.hidden = true
  picker.hidden = true
  picker.disabled = false
  cancel.hidden = false
  cancel.disabled = false
  copyButton.textContent = '复制'
  roomCode.value = ''
  peak.value = ''
  hashValue.value = ''
  transfer.hidden = false
  let receivedName = ''
  session = new TransferSession({
    state(phase, message) {
      status.dataset.phase = phase
      status.textContent = message
      if (phase !== 'storage') picker.hidden = storageError.hidden = true
      if (phase === 'saving') cancel.disabled = true
      if (phase === 'success' || phase === 'error' || phase === 'cancelled') {
        running = false
        cancel.hidden = true
        roomPanel.hidden = true
        lockForms(false)
      }
    },
    room(code) {
      roomCode.value = code
      roomPanel.hidden = false
    },
    metadata(meta, needsPicker) {
      receivedName = safeFilename(meta.name)
      element('file-info').textContent = meta.name + ' · ' + units(meta.size)
      element('file-mime').textContent = meta.mime || '未知'
      metadata.hidden = false
      picker.hidden = !needsPicker
    },
    progress(bytes, total, speed, eta) {
      metrics.hidden = false
      progress.value = total === 0 ? 1 : bytes / total
      element('bytes').textContent = units(bytes) + ' / ' + units(total)
      element('speed').textContent = speed ? units(speed) + '/s' : '速度待估算'
      element('eta').textContent = Number.isFinite(eta) ? '剩余 ' + Math.ceil(eta) + ' 秒' : '剩余时间待估算'
    },
    peak(bytes) {
      bufferRow.hidden = false
      peak.value = bytes.toString()
      peak.textContent = bytes.toLocaleString('zh-CN') + ' B'
      peak.dataset.bytes = bytes.toString()
    },
    window(blocks, adaptive) {
      windowRow.hidden = false
      windowSize.value = (adaptive ? '自适应' : '固定') + ' · ' + blocks + ' 块'
    },
    complete(hash, output) {
      hashRow.hidden = false
      hashValue.value = hash
      if (output?.kind === 'download') {
        downloadUrl = URL.createObjectURL(output.blob)
        download.href = downloadUrl
        download.download = receivedName
        download.hidden = false
        download.click()
      }
    },
    storageError(message) {
      storageError.textContent = message
      storageError.hidden = !message
    },
  }, file, memoryDownload, allowAdaptive)
  void session.start(code)
}

files.addEventListener('change', reportFileSelection)
files.addEventListener('cancel', reportFileSelection)
files.addEventListener('invalid', reportFileSelection)
sendForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const file = files.files?.[0]
  if (file) start(file)
})
roomInput.addEventListener('input', () => {
  roomInput.value = roomInput.value.toUpperCase()
  roomInput.setCustomValidity('')
})
receiveForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const code = roomInput.value.trim().toUpperCase()
  if (ROOM_CODE.test(code)) start(undefined, code)
  else {
    roomInput.setCustomValidity('请输入 6 位字母或数字')
    roomInput.reportValidity()
  }
})
copyButton.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(roomCode.value)
    copyButton.textContent = '已复制'
  } catch {
    copyButton.textContent = '请手动复制'
  }
})
picker.addEventListener('click', async () => {
  picker.disabled = true
  try {
    await session?.chooseDisk()
  } finally {
    picker.disabled = false
  }
})
cancel.addEventListener('click', () => session?.cancel())
window.addEventListener('pagehide', () => {
  session?.close()
  releaseDownload()
})
