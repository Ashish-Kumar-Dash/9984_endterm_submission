import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// The repository's .env, as the API server reads it (src/env.ts), so ACL_API_PORT set there reaches the proxy below.
// Variables set in the shell win.
const envFile = resolve(import.meta.dirname, '..', '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

function resolveDevPort(argv: readonly string[], env: NodeJS.ProcessEnv): number {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if ((arg === '--port' || arg === '-p') && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
    } else if (arg.startsWith('--port=') || arg.startsWith('-p=')) {
      const n = Number(arg.slice(arg.indexOf('=') + 1));
      if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
    }
  }
  const envPort = Number(env.ACL_UI_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) return envPort;
  return 5173;
}

// The API checks Host, Origin and the launch token (local-surface.ts). changeOrigin rewrites Host to the API's own
// address; Origin stays the UI's, which is what the API allows.
export default defineConfig({
  root: 'app',
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: resolveDevPort(process.argv, process.env),
    strictPort: true,
    // A regex, so the app's own /api.ts module is not proxied.
    proxy: { '^/api/': { target: `http://127.0.0.1:${process.env.ACL_API_PORT || 8787}`, changeOrigin: true } },
  },
  // Two pages: the chat (index.html) and the developer trace (dev.html, needs ACL_DEV_UI=1 on the server).
  build: { outDir: '../dist', emptyOutDir: true, rollupOptions: { input: { main: resolve(import.meta.dirname, 'app/index.html'), dev: resolve(import.meta.dirname, 'app/dev.html') } } },
});
