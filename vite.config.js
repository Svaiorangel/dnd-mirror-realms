import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  server: {
    host: true,
    port: 5173,
    strictPort: false,
    allowedHosts: true,
    cors: true,
  },
  preview: {
    host: true,
    port: 4173,
    strictPort: false,
    allowedHosts: true,
    cors: true,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/three/examples') || id.includes('node_modules/three/addons')) {
            return 'three-addons';
          }
          if (id.includes('node_modules/three')) {
            return 'three-core';
          }
          if (id.includes('/src/vfx/') || id.includes('/src/world/')) {
            return 'world-vfx';
          }
          if (id.includes('/src/ai/') || id.includes('/src/combat/')) {
            return 'combat-ai';
          }
          if (id.includes('/src/ui/') || id.includes('/src/audio/')) {
            return 'ui-audio';
          }
          return undefined;
        },
      },
    },
  },
});
