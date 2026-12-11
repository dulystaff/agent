import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } }, // Vite 8 compiles TSX with Oxc, not esbuild
  build: { assetsInlineLimit: 0 }, // no data: URLs, so the CSP holds
  server: { proxy: { '/api': 'http://localhost:4173' } }, // the stub server (test code), for `npm run test:ui` alongside `npm run test:stub`
  test: {
    environment: 'jsdom',
    setupFiles: ['src/test/setup.ts'],
    css: { include: [/app\.css/] }, // Vitest empties CSS by default; tokens.test.ts reads app.css
    include: ['src/**/*.test.{ts,tsx}', 'down/**/*.test.ts'],
  },
});
