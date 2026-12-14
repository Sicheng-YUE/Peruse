/// <reference types="vitest/config" />
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { shouldDropBuildLog } from './vite.logFilter.ts'

/**
 * pdfjs 运行时数据本地化（中文等 CJK PDF 需要 CMap；未嵌入的标准 14 字体需要 standard_fonts；
 * JPX/JBIG2 图像与 ICC 需要 wasm/iccs）。来自同一个精确锁定的 pdfjs-dist 包，版本与主包一致。
 *  - 构建：原样输出到 dist/assets/pdfjs/<目录>/…（放在 assets/ 下：后端托管时缺文件返回 404，而不是 index.html）
 *  - 开发：同一路径由中间件直接读 node_modules
 * 前端用同源绝对 URL 传给 getDocument（见 src/reader/pdfjsOptions.ts），不依赖 CDN，兼容 connect-src 'self' 的 CSP。
 * quickjs（PDF 内 JavaScript 执行）不需要：前端不开启 enableScripting。
 */
const PDFJS_DATA_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs'] as const
const PDFJS_PUBLIC_PREFIX = 'assets/pdfjs'
const PDFJS_SKIP = /^quickjs/
/** 唯一的 Tailwind 入口样式；sourcemap 警告过滤只认这一个文件 */
const CSS_ENTRY = resolve(import.meta.dirname, 'src/index.css')

function pdfjsRoot(): string {
  const require = createRequire(import.meta.url)
  return dirname(require.resolve('pdfjs-dist/package.json'))
}

function pdfjsDataFiles(root: string): string[] {
  const out: string[] = []
  for (const d of PDFJS_DATA_DIRS) {
    for (const name of readdirSync(join(root, d))) {
      if (PDFJS_SKIP.test(name)) continue
      if (statSync(join(root, d, name)).isFile()) out.push(`${d}/${name}`)
    }
  }
  return out
}

const DATA_MIME: Record<string, string> = {
  '.wasm': 'application/wasm',
  '.js': 'text/javascript',
  '.ttf': 'font/ttf',
}

function pdfjsAssets(): Plugin {
  const root = pdfjsRoot()
  return {
    name: 'peruse-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use(`/${PDFJS_PUBLIC_PREFIX}/`, (req, res, next) => {
        const rel = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/+/, '')
        const file = resolve(root, rel)
        const inData = PDFJS_DATA_DIRS.some((d) => file.startsWith(join(root, d) + sep))
        if (!inData || PDFJS_SKIP.test(relative(root, file).split(sep).pop() ?? '')) return next()
        const ok = (() => {
          try {
            return statSync(file).isFile()
          } catch {
            return false
          }
        })()
        if (!ok) {
          res.statusCode = 404
          return res.end()
        }
        res.setHeader('Content-Type', DATA_MIME[extname(file)] ?? 'application/octet-stream')
        createReadStream(file).pipe(res)
      })
    },
    generateBundle() {
      for (const rel of pdfjsDataFiles(root)) {
        this.emitFile({ type: 'asset', fileName: `${PDFJS_PUBLIC_PREFIX}/${rel}`, source: readFileSync(join(root, rel)) })
      }
    },
  }
}

function mockFixtureAssets(): Plugin {
  const root = resolve(import.meta.dirname, '../prototype/v02/public/assets')
  return {
    name: 'peruse-mock-fixture-assets',
    configureServer(server) {
      server.middlewares.use('/__mock_assets__/', (req, res, next) => {
        const rel = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/+/, '')
        const file = resolve(root, rel)
        if (!file.startsWith(root + sep)) return next()
        try {
          if (!statSync(file).isFile()) return next()
        } catch {
          return next()
        }
        res.setHeader('Content-Type', extname(file) === '.png' ? 'image/png' : 'application/octet-stream')
        createReadStream(file).pipe(res)
      })
    },
  }
}

// 开发服务器只绑定 127.0.0.1；/api 代理到本机后端。
// 端口用环境变量配置（非 VITE_ 前缀，不会暴露到浏览器包里），与后端 docs/spec/api.md 同名：
//   PERUSE_PORT      后端 API 端口（默认 8000，与 backend/start.sh 一致）
//   PERUSE_DEV_PORT  Vite 开发端口（默认 5173；改了要同步设置后端 PERUSE_DEV_ORIGIN）
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'PERUSE_')
  const apiHost = '127.0.0.1'
  const apiPort = Number(process.env.PERUSE_PORT || env.PERUSE_PORT || 8000)
  const devPort = Number(process.env.PERUSE_DEV_PORT || env.PERUSE_DEV_PORT || 5173)
  const apiTarget = `http://${apiHost}:${apiPort}`

  return {
    plugins: [react(), tailwindcss(), pdfjsAssets(), mockFixtureAssets()],
    server: {
      host: '127.0.0.1',
      port: devPort,
      strictPort: true,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: false,
          // SSE 需要即时下发，不能被代理缓冲
          configure: (proxy) => {
            proxy.on('proxyRes', (proxyRes) => {
              if (String(proxyRes.headers['content-type'] ?? '').includes('text/event-stream')) {
                proxyRes.headers['cache-control'] = 'no-cache'
                proxyRes.headers['x-accel-buffering'] = 'no'
              }
            })
          },
        },
      },
    },
    preview: {
      host: '127.0.0.1',
      port: devPort,
      strictPort: true,
      proxy: { '/api': { target: apiTarget } },
    },
    build: {
      target: 'es2022',
      sourcemap: true,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
              { name: 'vendor-katex', test: /node_modules[\\/]katex[\\/]/, priority: 25 },
              {
                name: 'vendor-markdown',
                test: /node_modules[\\/](react-markdown|remark-|rehype-|unified|mdast-|micromark|hast-|unist-|vfile)/,
                priority: 20,
              },
            ],
          },
        },
        onLog(level, log, handler) {
          if (shouldDropBuildLog(level, log, CSS_ENTRY)) return
          handler(level, log)
        },
      },
    },
    test: {
      environment: 'jsdom',
      globals: false,
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
      css: false,
    },
  }
})
