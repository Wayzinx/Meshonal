import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const entry = fileURLToPath(new URL('../../cli/src/standalone-link.ts', import.meta.url))
const name = 'downloads/meshonal-link.mjs'
const metaName = 'downloads/meshonal-link.meta.json'
const PLACEHOLDER = '__MESHONAL_LINK_BUILD_ID__'

// Build from the same client as the CLI. The downloaded file uses only Node built-ins.
async function bundle() {
  const result = await build({
    configFile: false, publicDir: false, logLevel: 'error', ssr: { noExternal: ['@meshonal/core', '@meshonal/harness'] },
    build: {
      ssr: entry, write: false, target: 'node20', minify: false,
      // Link 只用解析器与设备配方。跳过 core 统一出口中未引用模块的初始化（schema、YAML 等）。
      rollupOptions: { treeshake: { moduleSideEffects: id => id !== fileURLToPath(new URL('../../core/dist/index.js', import.meta.url)) }, output: { format: 'es', inlineDynamicImports: true } },
    },
  })
  const chunk = result.output.find(item => item.type === 'chunk' && item.isEntry)
  if (!chunk || chunk.imports.some(id => !id.startsWith('node:'))) throw new Error('Link 下载包依赖不完整')
  if (!chunk.code.includes(PLACEHOLDER)) throw new Error('Link 下载包缺少构建标识')
  const buildId = createHash('sha256').update(chunk.code).digest('hex').slice(0, 16)
  const code = chunk.code.replaceAll(PLACEHOLDER, buildId)
  const sha256 = createHash('sha256').update(code).digest('hex')
  const meta = {
    buildId,
    sha256,
    bytes: Buffer.byteLength(code, 'utf8'),
    builtAt: new Date().toISOString(),
  }
  return { code, meta }
}

export function linkDownload() {
  return {
    name: 'meshonal-link-download',
    async generateBundle() {
      const { code, meta } = await bundle()
      this.emitFile({ type: 'asset', fileName: name, source: code })
      this.emitFile({ type: 'asset', fileName: metaName, source: JSON.stringify(meta, null, 2) + '\n' })
    },
    configureServer(server) {
      server.middlewares.use('/' + name, async (request, response, next) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return next()
        try {
          const { code, meta } = await bundle()
          response.setHeader('Content-Type', 'text/javascript; charset=utf-8')
          response.setHeader('Cache-Control', 'no-cache')
          response.setHeader('X-Meshonal-Link-Build', meta.buildId)
          response.setHeader('X-Meshonal-Link-SHA256', meta.sha256)
          response.end(request.method === 'HEAD' ? undefined : code)
        } catch (error) { next(error) }
      })
      server.middlewares.use('/' + metaName, async (request, response, next) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return next()
        try {
          const { meta } = await bundle()
          response.setHeader('Content-Type', 'application/json; charset=utf-8')
          response.setHeader('Cache-Control', 'no-cache')
          response.end(request.method === 'HEAD' ? undefined : JSON.stringify(meta))
        } catch (error) { next(error) }
      })
    },
  }
}
