import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// The API checks Host, Origin and the launch token (local-surface.ts). changeOrigin rewrites Host to the API's own
// address; Origin stays the UI's, which is what the API allows.
export default defineConfig({
  root: 'app',
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // A regex, so the app's own /api.ts module is not proxied.
    proxy: { '^/api/': { target: `http://127.0.0.1:${process.env.ACL_API_PORT ?? 8787}`, changeOrigin: true } },
  },
  // Two pages: the chat (index.html) and the developer trace (dev.html, needs ACL_DEV_UI=1 on the server).
  build: { outDir: '../dist', emptyOutDir: true, rollupOptions: { input: { main: resolve(import.meta.dirname, 'app/index.html'), dev: resolve(import.meta.dirname, 'app/dev.html') } } },
});
