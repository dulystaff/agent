import { defineConfig, devices } from '@playwright/test';

// One stub server holds one world for every test, so the tests run one at a time.
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  use: { baseURL: 'http://localhost:4173' },
  webServer: { command: 'npm run build && node e2e/stub-server.ts 4173', url: 'http://localhost:4173', reuseExistingServer: !process.env.CI },
  projects: [
    {
      name: 'phone-light',
      use: { browserName: 'chromium', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: devices['iPhone 15'].userAgent, colorScheme: 'light' },
    },
    { name: 'desktop-dark', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, colorScheme: 'dark' } },
  ],
});
