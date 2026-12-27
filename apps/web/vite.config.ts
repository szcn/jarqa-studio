import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig(({ mode }) => {
  // Ports come from the process env first, then the repo-root .env (see .env.example).
  const env = { ...loadEnv(mode, repoRoot, 'STUDIO_'), ...process.env };
  const webPort = Number(env.STUDIO_WEB_PORT ?? 8900);
  const apiTarget = `http://127.0.0.1:${Number(env.STUDIO_PORT ?? 8901)}`;
  const proxy = { '/api': { target: apiTarget, ws: true, changeOrigin: false } };

  return {
    plugins: [react(), tailwindcss()],
    server: { host: '127.0.0.1', port: webPort, strictPort: true, proxy },
    preview: { host: '127.0.0.1', port: webPort, strictPort: true, proxy },
    build: {
      target: 'es2024',
      sourcemap: false,
      rolldownOptions: {
        output: {
          // Libraries the shell always needs, as stable chunks that stay cached across app
          // releases. Everything else is split by the dynamic imports (pages, workspace, dialogs).
          codeSplitting: {
            groups: [
              { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
              {
                name: 'router',
                test: /node_modules[\\/]@tanstack[\\/](react-router|router-core|history|store|react-store)[\\/]/,
              },
              // `zod-config` rides along so it runs after zod and before the first schema.
              {
                name: 'contracts',
                test: /node_modules[\\/]zod[\\/]|packages[\\/]contracts[\\/]|src[\\/]zod-config\.ts$/,
              },
            ],
          },
        },
      },
    },
  };
});
