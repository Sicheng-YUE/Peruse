/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 'mock' 时使用内置 mock 数据，不连后端 */
  readonly VITE_API_MODE?: 'mock' | 'http'
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
