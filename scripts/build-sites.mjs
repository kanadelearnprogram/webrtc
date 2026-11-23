import { copyFile, cp, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const client = await build({ root, configFile: false, mode: 'sites', build: { write: false } })
const assets = Object.fromEntries(client.output.map((item) => [
  '/' + item.fileName,
  item.type === 'chunk' ? item.code : typeof item.source === 'string' ? item.source : new TextDecoder().decode(item.source),
]))

await build({
  root,
  configFile: false,
  build: {
    outDir: 'dist/server',
    emptyOutDir: false,
    lib: { entry: 'src/server/worker.ts', formats: ['es'], fileName: () => 'index.js' },
  },
  plugins: [{
    name: 'sites-assets',
    resolveId(id) {
      if (id === 'virtual:sites-assets') return '\0' + id
    },
    load(id) {
      if (id === '\0virtual:sites-assets') return 'export default ' + JSON.stringify(assets)
    },
  }],
})

const path = (relative) => new URL(relative, new URL('..', import.meta.url))
await mkdir(path('dist/.openai'), { recursive: true })
await copyFile(path('.openai/hosting.json'), path('dist/.openai/hosting.json'))
await cp(path('drizzle'), path('dist/.openai/drizzle'), { recursive: true })
