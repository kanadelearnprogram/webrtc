import { defineConfig } from '@playwright/test'

const port = Number(process.env.PLAYWRIGHT_PORT ?? '43217')
const baseURL = 'http://127.0.0.1:' + port

export default defineConfig({
  testDir: '.',
  testMatch: 'browser.spec.ts',
  workers: 1,
  timeout: 300_000,
  reporter: [['list']],
  use: { baseURL },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port ' + port,
    url: baseURL,
    env: { VITE_STUN_URL: '', VITE_HASH_WORKER: '1' },
    cwd: process.cwd(),
  },
})
