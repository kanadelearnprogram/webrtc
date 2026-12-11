import { attachSignaling } from '../../src/server/signaling'
import { runWorker } from './worker-impl'

runWorker(attachSignaling as any)
