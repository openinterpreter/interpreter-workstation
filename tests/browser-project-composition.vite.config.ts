/** Test-only static bundle so nested Pi CommonJS dependencies use Rollup interop. */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  plugins: [react()],
  resolve: { alias: { '@': resolve(import.meta.dirname, '../src') } },
  build: { outDir: '/tmp/browser-project-composition-fixture',
    emptyOutDir: true, rollupOptions: {
      input: resolve(import.meta.dirname, 'browser-project-composition.html'),
    } },
});
