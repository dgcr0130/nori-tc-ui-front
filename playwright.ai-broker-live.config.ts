import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'ai-broker-live.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 420_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  outputDir: './test-results/ai-broker-live',
  // 실제 로그인 입력이나 화면이 자동 진단 자료에 남지 않도록 한다.
  use: { trace: 'off', screenshot: 'off', video: 'off', locale: 'ko-KR' },
  projects: [{ name: 'tc-ai-broker-live', use: devices['Desktop Chrome'] }],
})
