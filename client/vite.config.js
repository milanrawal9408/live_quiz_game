import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4000',
        changeOrigin: true
      },
      '/socket.io': {
        target: 'http://127.0.0.1:4000',
        ws: true,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('error', (err) => {
            if (err && (err.code === 'ECONNRESET' || err.code === 'ECONNABORTED')) {
              return;
            }
            console.error('[vite ws proxy]', err?.message || err);
          });
        }
      }
    }
  }
});
