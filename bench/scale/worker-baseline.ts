import { attachSignaling } from './baseline/signaling'
import { runWorker } from './worker-impl'

runWorker(attachSignaling as any)
