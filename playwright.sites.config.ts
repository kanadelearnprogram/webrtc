import { defineConfig } from '@playwright/test'

const port = 43179
const baseURL = 'http://127.0.0.1:' + port
const wrangler = 'npx --yes --package=wrangler@4.166.0 -- wrangler'
const local = ' --local --config wrangler.sites.jsonc --persist-to .wrangler/sites-e2e'

export default defineConfig({
  testDir: 'tests/sites',
  outputDir: '.wrangler/sites-test-results',
  workers: 1,
  use: { baseURL, channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL },
  webServer: {
    command: 'npm run build:sites && ' + wrangler + ' d1 migrations apply DB' + local
      + ' && ' + wrangler + ' dev' + local + ' --ip 127.0.0.1 --port ' + port,
    url: baseURL,
    env: { VITE_STUN_URL: '', WRANGLER_SEND_METRICS: 'false' },
    timeout: 120_000,
  },
})
