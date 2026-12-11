import { defineConfig, devices } from '@playwright/test';

const CI = !!process.env.CI;

// One stub server holds one world for every test, so the tests run one at a time. It is always started fresh, never reused: a server
// already on the port (`npm run test:stub`, an old run) would test an old build, so Playwright stops with an error instead. CI builds the
// site in the step before, so there the command only starts the stub. The stub is test code and starts only with DULYSTAFF_TEST=1.
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  forbidOnly: CI,
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: 'http://localhost:4173', timezoneId: 'UTC', trace: 'retain-on-failure' },
  webServer: { command: `${CI ? '' : 'npm run build && '}node e2e/stub-server.ts 4173`, url: 'http://localhost:4173', reuseExistingServer: false, env: { DULYSTAFF_TEST: '1' } },
  projects: [
    {
      name: 'phone-light',
      testIgnore: 'stub.spec.ts',
      use: { browserName: 'chromium', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: devices['iPhone 15'].userAgent, colorScheme: 'light' },
    },
    { name: 'desktop-dark', testIgnore: 'stub.spec.ts', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 }, colorScheme: 'dark' } },
    { name: 'stub', testMatch: 'stub.spec.ts' }, // API calls only: no browser, no screen size
  ],
});
