# Peruse · 前端（F1 导入与阅读）

React 19 + TypeScript + Vite 8 + Tailwind 4（主题用 CSS 变量 Token）+ 原生 pdfjs-dist 6.5.438。
依赖全部精确锁定（无 `^`/`~`），以 `pnpm-lock.yaml` 为准；pdfjs 主包与 worker 来自同一个包，版本必然一致。

## 运行

本机没有全局 pnpm 时用 corepack（Node ≥ 22 自带），`packageManager` 已锁定 pnpm 9.15.9：

```bash
cd frontend
corepack pnpm install --frozen-lockfile

corepack pnpm dev        # http://127.0.0.1:5173，/api 代理到 127.0.0.1:8000（需先 bash backend/start.sh）
corepack pnpm dev:mock   # 不连后端，用内置 mock 数据跑通全部页面
corepack pnpm build      # 产物在 dist/，生产模式由后端 Uvicorn 托管
corepack pnpm test       # vitest
corepack pnpm lint
```

契约测试默认只跑 mock 与契约服务端；对真实后端跑（建议用临时 `PERUSE_DATA_DIR` 启动后端，且 `PERUSE_DEV_ORIGIN` 不影响这条 Node 直连）：

```bash
PERUSE_PORT=8000 corepack pnpm test src/api/contract.live.test.ts        # 加 PERUSE_LIVE_ARXIV=1 另测 arXiv 在线导入
```

端口配置（非 `VITE_` 前缀，不进浏览器包，名字与后端一致）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PERUSE_PORT` | 8000 | 后端 API 端口（代理目标 `http://127.0.0.1:$PERUSE_PORT`） |
| `PERUSE_DEV_PORT` | 5173 | Vite 开发端口；改了要同步设置后端 `PERUSE_DEV_ORIGIN` |

开发服务器与 preview 只绑定 `127.0.0.1`。

## pdfjs 本地数据与 CSP

- 中文等 CJK PDF 常用非嵌入 CID 字体，需要 pdfjs 预置 CMap。构建时 `vite.config.ts` 的 `pdfjsAssets` 插件把锁定版
  `pdfjs-dist` 的 `cmaps/`、`standard_fonts/`、`wasm/`、`iccs/` 原样输出到 `dist/assets/pdfjs/`（开发时同一路径直接读
  `node_modules`），`getDocument` 用同源绝对地址加载（`src/reader/pdfjsOptions.ts`），不依赖 CDN。
- 页面不含内联脚本（首帧主题脚本在 `public/theme-boot.js`），pdfjs 6.5 不使用 `eval`，worker 同源加载。
  后端托管 `dist/` 时可直接配下面这条 CSP（已在 Chrome 158 下用中文 PDF 与 arXiv 论文验证，无违规）：

```
default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:;
font-src 'self'; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'
```

  `'wasm-unsafe-eval'` 供 pdfjs 解码 JPX/JBIG2 图像；去掉时 pdfjs 回退到同目录的 `*_nowasm_fallback.js`。
  开发模式（Vite HMR 注入内联脚本）不适用这条 CSP。

## Mock 模式

`dev:mock`（即 `vite --mode mock`）或开发模式下「设置 → 数据来源」切到“内置 mock”。生产构建（`pnpm build`）不包含 mock 代码，始终连接本地后端。mock 按 `docs/spec/api.md` 模拟阶段与错误，
数据只在内存中，刷新即重置。演示错误态：

- 上传文件名含 `encrypted` 的 PDF → 加密 PDF（不可重试）
- 文件名含 `broken` → 解析失败（可重试，重试成功）
- arXiv `0000.00000` → arXiv 限流（可重试）；`9999.99999` → 找不到论文
- 非 `.pdf/.docx` → 不支持的格式（本地预检拦截）

## 章节树键盘约定

右栏章节树按 WAI-ARIA 树模式实现，但**选中不跟随焦点**：

- ↑/↓、Home/End、←/→ 只移动焦点（以及折叠、展开），不跳页。
- Enter 或空格才选中并让左栏跳页，与鼠标点击走同一个处理。

原因：选中会触发 PDF 跳页，方向键浏览时如果每按一下就跳页，原文会不停跳动。WAI-ARIA 树模式允许选中与焦点分离。

三种状态在视觉上分开（只用现有 Token）：

| 状态 | 视觉 | 属性 |
| --- | --- | --- |
| 焦点 | 2px accent 描边 | `:focus-visible` |
| 选中 | page 底色 + 左侧 3px accent 竖条 | `aria-selected="true"`，只在最近打开的一项上 |
| 当前阅读位置 | accent 文字色 | `aria-current="location"` |

树上方有一行提示“方向键浏览章节，Enter 或空格打开”，通过 `aria-describedby` 关联到树。

## 目录

```
src/api/        类型（对齐 docs/spec/api.md）、HTTP 客户端 + SSE、mock、示例 NormalizedPaperDoc
src/theme/      方案 A/B × 亮/暗，localStorage 持久化（try/catch）
src/lib/        章节树与跳页回退、arXiv 标识、分栏、hash 路由、本地“最近打开”
src/reader/     pdfjs 画布、分栏、章节树
src/pages/      论文库、精读室
```
