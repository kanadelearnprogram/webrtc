import { defineConfig } from 'vite'
import { attachSignaling } from './src/server/signaling'

export default defineConfig({
  server: { host: '0.0.0.0', port: 5173, strictPort: true },
  plugins: [{
    name: 'signaling',
    configureServer({ httpServer }) {
      if (httpServer) attachSignaling(httpServer)
    },
    configurePreviewServer({ httpServer }) {
      attachSignaling(httpServer)
    },
  }],
})
