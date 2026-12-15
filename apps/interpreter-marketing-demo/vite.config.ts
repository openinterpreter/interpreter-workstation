import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const repoRoot = path.resolve(__dirname, "../..");

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "preload-lantern-renderer",
      apply: "build",
      transformIndexHtml(html, ctx) {
        // Start downloading the real renderer at document parse time. Keep
        // execution ordered: register the immutable files before App imports.
        const bundle = ctx.bundle;
        if (!bundle) return html;
        const assets = new Set<string>();
        function collect(file: string) {
          const chunk = bundle?.[file];
          if (assets.has(file) || chunk?.type !== "chunk" || chunk.isEntry) return;
          assets.add(file);
          chunk.imports.forEach(collect);
          chunk.viteMetadata?.importedCss.forEach(css => assets.add(css));
        }
        for (const chunk of Object.values(bundle)) {
          if (chunk.type === "chunk" && (chunk.facadeModuleId === path.resolve(repoRoot, "src/main.tsx")
            || chunk.facadeModuleId === path.resolve(__dirname, "src/field-lantern/index.ts"))) {
            collect(chunk.fileName);
          }
        }
        return { html, tags: [{
          tag: "script",
          injectTo: "head-prepend",
          children: `{
            const q = new URLSearchParams(location.search);
            if (q.get('demo') === 'marketing' && q.get('useCase') === 'field-lantern' &&
                !q.has('endpoint') && !q.has('surface')) {
              for (const asset of ${JSON.stringify([...assets])}) {
                const link = document.createElement('link');
                link.rel = asset.endsWith('.css') ? 'preload' : 'modulepreload';
                if (link.rel === 'preload') link.as = 'style';
                link.crossOrigin = '';
                link.href = './' + asset;
                document.head.append(link);
              }
            }
          }`,
        }] };
      },
    },
  ],
  root: __dirname,
  publicDir: path.resolve(__dirname, "public"),
  envDir: repoRoot,
  // Relative assets let the renderer live at any host path.
  base: "./",
  build: {
    outDir: path.resolve(__dirname, "dist"),
    emptyOutDir: true,
  },
  server: {
    port: 4174,
    strictPort: true,
    fs: {
      allow: [repoRoot],
    },
  },
  preview: {
    port: 4174,
    strictPort: true,
  },
  resolve: {
    alias: {
      "@": path.resolve(repoRoot, "src"),
    },
  },
  optimizeDeps: {
    exclude: ["pdfjs-dist"],
  },
});
