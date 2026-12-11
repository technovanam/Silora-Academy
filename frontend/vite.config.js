import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Every build gets its own id. The portal compares it with /version.json (written next to
// the build) and reloads itself when a newer version has been deployed (src/portal/lib/update.js).
const BUILD_ID = new Date().toISOString()
const buildVersion = () => ({
  name: 'build-version',
  apply: 'build',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ id: BUILD_ID }) })
  },
})

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), buildVersion()],
  define: { 'import.meta.env.VITE_BUILD_ID': JSON.stringify(BUILD_ID) },

  // Configure the dev server to handle SPA routing
  server: {
    historyApiFallback: true,
  },

  // Configure the preview server to handle SPA routing
  preview: {
    historyApiFallback: true,
  },
})
