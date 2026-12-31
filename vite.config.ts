import { defineConfig } from 'vite'

// Keep the editor and its document engine cacheable across dashboard-only changes.
export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/prosemirror-')) return 'editor-engine'
          if (id.includes('/node_modules/@tiptap/')) return 'editor'
        },
      },
    },
  },
})
