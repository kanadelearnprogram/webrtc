import { defineConfig } from '@playwright/test'

const port = Number(process.env.PLAYWRIGHT_PORT ?? '43173')
const baseURL = 'http://127.0.0.1:' + port

export default defineConfig({
  testDir: 'tests/e2e',
  workers: 1,
  timeout: 45_000,
  use: { baseURL, channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port ' + port,
    url: baseURL,
    env: { VITE_STUN_URL: '' },
  },
})
