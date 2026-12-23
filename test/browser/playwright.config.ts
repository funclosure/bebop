import { defineConfig, devices } from '@playwright/test'
// Files end in .pw.ts so that `bun test` doesn't pick them up. phone*.pw.ts run in WebKit at iPhone
// size, mac*.pw.ts in Chromium at desktop size.
export default defineConfig({
  testDir: import.meta.dirname,
  outputDir: process.env.BEBOP_TEST_OUT || '../../node_modules/.cache/bebop-browser',
  fullyParallel: true,
  workers: 6,
  retries: 0, // a flake should show
  timeout: 20_000,
  expect: { timeout: 4_000 },
  reporter: 'list',
  use: { serviceWorkers: 'block', actionTimeout: 5_000, screenshot: 'only-on-failure' },
  projects: [
    { name: 'phone', testMatch: /phone.*\.pw\.ts$/, use: { ...devices['iPhone 15 Pro'], viewport: { width: 393, height: 852 } } },
    { name: 'mac', testMatch: /mac.*\.pw\.ts$/, use: { browserName: 'chromium', viewport: { width: 1440, height: 900 } } },
  ],
})
