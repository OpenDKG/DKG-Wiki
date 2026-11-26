// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  retries: 0,
  use: {
    baseURL: process.env.OPENDKG_E2E_URL ?? 'http://127.0.0.1:3929',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  reporter: process.env.CI
    ? [['list'], ['json', { outputFile: 'e2e-results.json' }]]
    : 'list'
})
