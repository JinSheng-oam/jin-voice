import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import process from 'node:process'

const manualChunks = (id) => {
  if (!id.includes('node_modules')) return

  if (id.includes('react-icons')) {
    return 'ui-icons'
  }

  if (id.includes('react') || id.includes('scheduler')) {
    return 'react-core'
  }

  if (id.includes('socket.io-client') || id.includes('mediasoup-client') || id.includes('simple-peer')) {
    return 'realtime-core'
  }

  if (id.includes('zustand')) {
    return 'state-core'
  }
}

export default defineConfig(() => {
  const go = process.env.VITE_GO_BACKEND === '1'
  const port = go ? process.env.JINVOICE_GO_PORT || '6100' : process.env.JINVOICE_DEV_SERVER_PORT || '6000'
  const backendTarget = `http://127.0.0.1:${port}`
  const localProxy = {
    '/api': {
      target: backendTarget,
      changeOrigin: !go,
    },
    '/socket.io': {
      target: backendTarget,
      changeOrigin: true,
      ws: true,
    },
    '/site-media': {
      target: backendTarget,
      changeOrigin: true,
    },
  }

  if (go) localProxy['^/ws$'] = { target: backendTarget, ws: true, changeOrigin: false }
  return {
    base: './',
    plugins: [
      react(),
      nodePolyfills({
        globals: {
          Buffer: true,
          global: true,
          process: true,
        },
      }),
    ],
    build: {
      rollupOptions: {
        output: {
          manualChunks,
        },
      },
    },
    server: {
      host: go ? '127.0.0.1' : true,
      port: 5173,
      proxy: localProxy,
    },
    preview: {
      host: '127.0.0.1',
      port: 4173,
      strictPort: true,
      proxy: localProxy,
    },
    test: {
      globals: true,
      environment: 'node',
    },
  }
})
