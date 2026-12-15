import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

/** Separate static/browser-only artifact: it never loads the Electron/OIX entrypoint. */
export default defineConfig({
  root: resolve(import.meta.dirname, '..'),
  base: './',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': resolve(import.meta.dirname, '../src') } },
  build: {
    outDir: 'dist-browser-project',
    emptyOutDir: true,
    rollupOptions: { input: [
      resolve(import.meta.dirname, 'index.html'),
      resolve(import.meta.dirname, 'simple/index.html'),
    ] },
  },
  server: { host: '127.0.0.1', port: 0, headers },
  preview: { host: '127.0.0.1', headers },
});
