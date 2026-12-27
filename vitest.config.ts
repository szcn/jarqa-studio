import { defineConfig } from 'vitest/config';

// Projeler: contracts (birim), web (birim, tarayıcı benzeri ortam), server (bütünleşme, gerçek SQLite),
// mcp (birim + sahte Studio'ya karşı HTTP).
export default defineConfig({
  test: {
    projects: ['packages/contracts', 'apps/web', 'apps/server', 'apps/mcp'],
  },
});
