import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  use: {
    baseURL: 'http://127.0.0.1:4179',
    browserName: 'chromium',
    serviceWorkers: 'block',
    launchOptions: { executablePath: process.env.DASHBOARD_BROWSER },
  },
  workers: 1,
  webServer: {
    command: 'npm run dev -- --port 4179 --strictPort',
    url: 'http://127.0.0.1:4179',
    env: {
      VITE_SUPABASE_URL: 'http://127.0.0.1:54321',
      VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_synthetic_browser_test',
    },
  },
});
