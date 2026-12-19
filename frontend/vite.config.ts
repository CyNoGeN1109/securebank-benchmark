/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';

/**
 * The production CSP in index.html forbids inline scripts and injected <style> elements.
 * Vite's dev server needs both (React Fast Refresh preamble, CSS HMR, websocket), so in
 * `vite serve` ONLY we swap in a development policy. `vite build` keeps the strict policy.
 * Note: neither policy ever allows 'unsafe-eval'.
 */
function devCspPlugin(): Plugin {
  return {
    name: 'securebank-dev-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(
        /content="default-src 'none';[^"]*"/,
        `content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self' ws://localhost:5173; base-uri 'none'; form-action 'self'; object-src 'none'; frame-src 'none'"`,
      );
    },
  };
}

// The API runs on :8080 in development. Proxying keeps the SPA and API same-origin so that
// SameSite=Strict cookies, the Origin check and the double-submit CSRF token all work unchanged.
export default defineConfig({
  plugins: [react(), devCspPlugin()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        changeOrigin: false,
        secure: true,
      },
    },
  },
  build: {
    sourcemap: false,
    target: 'es2022',
    assetsInlineLimit: 0, // never inline assets as data: URIs (keeps CSP img-src/font-src strict)
    modulePreload: { polyfill: false }, // the polyfill is an inline script, which CSP forbids
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});
