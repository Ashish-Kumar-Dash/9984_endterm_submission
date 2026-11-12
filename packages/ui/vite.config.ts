import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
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
    proxy: { '^/api/': { target: 'http://127.0.0.1:8787', changeOrigin: true } },
  },
  build: { outDir: '../dist', emptyOutDir: true },
});
