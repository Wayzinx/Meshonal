import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { linkDownload } from './scripts/link-download.mjs'

// 开发代理：默认指向 meshonal serve 的 4870；联调别的端口时用 MESHONAL_API=http://127.0.0.1:4883 npm run dev -w @meshonal/web
const api = process.env.MESHONAL_API ?? 'http://127.0.0.1:4870'

export default defineConfig({
  plugins: [react(), linkDownload()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: api,
        changeOrigin: true,
        ws: true,
        // 服务端写请求与 WebSocket 升级均校验 Origin：经代理转发的请求改成目标地址，换端口联调也不会 403
        configure: (proxy) => {
          proxy.on('proxyReq', (req) => req.getHeader('origin') && req.setHeader('origin', api))
          proxy.on('proxyReqWs', (req) => req.getHeader('origin') && req.setHeader('origin', api))
        },
      },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 900 },
})
