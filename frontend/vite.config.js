import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // Version que queda en cada registro de error.
  define: {
    __APP_VERSION__: JSON.stringify(
      `${(process.env.RENDER_GIT_COMMIT || 'local').slice(0, 8)} ${new Date().toISOString().slice(0, 16)}`,
    ),
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
})
