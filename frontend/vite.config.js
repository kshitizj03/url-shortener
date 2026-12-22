import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 3000,
    proxy: {
      // `npm run dev` in ../worker serves the API on 8787.
      // changeOrigin: new short links then point at 8787, which can redirect them; this server can't.
      '/api': { target: 'http://localhost:8787', changeOrigin: true },
    },
  },
})
