import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  base: '/hydraulic/',
  plugins: [react()],
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  server: {
    port: 5173,
    proxy: {
      '/api/hydraulic': {
        target: 'http://localhost:1949',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: '../public/hydraulic',
    emptyOutDir: true,
    cssCodeSplit: false,
    lib: {
      entry: path.resolve(__dirname, 'src/mount.tsx'),
      name: 'WOHydraulicApp',
      formats: ['iife'],
      fileName: () => 'hyd-module.js',
    },
    rollupOptions: {
      output: {
        assetFileNames: (assetInfo) => {
          const name = assetInfo.name || '';
          if (name.endsWith('.css')) return 'hyd-module.css';
          return 'assets/[name]-[hash][extname]';
        },
      },
    },
  },
});
