/**
 * pdfjs-dist 初始化。主包与 worker 来自同一个精确锁定的 pdfjs-dist 包（package.json 无 ^/~），
 * worker 由 Vite 以 ?url 打包到本地产物，版本必然与主包一致；不要改成 CDN worker。
 * 该模块只被动态 import，避免把 pdfjs 打进首屏包。
 */
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export { pdfjs }
export type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
