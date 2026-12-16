# Peruse · 循文 (v2.3.1)

> **展卷明理 · 逐段见微** — 面向学术研究者的本地论文精读与自适应视觉工作台。

Peruse（循文）把 PDF / DOCX / arXiv 论文解析为可溯源的结构化文档，并按每篇论文的自身特征**动态装配右栏可视化组件**；无论是公式重度的架构论文、几乎无公式的基准评测论文，还是医学临床与语料标注论文，都能让初学者一眼看懂大白话，同时让研究者一键核对原表、公式维度与原文出处。

## 宣传片

🎬 [Peruse · 展卷明理 — 宣传片](https://github.com/Sicheng-YUE/Peruse/releases/download/v2.2.2/Peruse-Promo.mp4)（MP4，约 160 MB）

> 制作：GPT-6.3 Astra

---

## 核心特性

### 1. 两级自适应视觉工作台
- **论文级 AI 视图路由**：自动分析全文结构指纹（实质公式数、实验表数、插图数、符号密度与领域语境），为不同论文自动装配 2–4 个高信噪比专精视图，隐藏无关卡片（并通过 `+ 视图` 保留随时召回入口）：
  - **公式解剖台**：KaTeX 渲染、可点击公式零件白话拆解、张量维度流与序列长度复杂度滑块。
  - **指标落差哑铃图**：直观对比双指标断崖差距（如文本 F1 vs 联合定位通过率）。
  - **退化 / 分层坡度图**：呈现不同难度或阈值下的模型走势与排名反超。
  - **消融实验台**：严格查自原表真实数据行，点选变体即刻查看指标变化。
  - **局限与失败解剖板**：汇总论文边界条件、失分归因与落地避坑建议。
  - **语料 / 临床可信度体检**：队列/语料规模统计漏斗与多中心/合规红绿灯检查。
  - **脉络与辩证板**：方法演进分类树 + 作者主张 vs 审稿人边界追问。
- **段落级「随读」自动变身镜头**：随着左栏滚动或点击，右栏「随读」自动在 **公式拆解 / 数据表格 / 图解看点 / 局限避坑 / 白话导读** 镜头间平滑切换；所有章节、插图与表格均提供全中文解读，并支持对任意单段一键或自动触发**逐段专属精解**。

### 2. 纸墨学刊 × 寒山墨玉（昼夜同源松绿美学）
- **昼 · 宣纸松烟**：暖宣纸 `#F6F3EC` + 松烟墨绿 `#1E463B` + 朱砂印泥 `#B44927`。
- **夜 · 寒山墨玉**：深松墨砚台底 `#0D1210` + 雅翠松绿 `#5EB391` + 暖印朱砂 `#E07856`。
- 内置径向水墨扩散昼夜切换过渡（View Transition API）、书卷启封开屏动画、宣纸微噪点纸纹，以及宽屏书架/全景页的空白侧边「藏书札记」「墨水阅读进度尺」与「卷内书签」。

### 3. 事实核验与本地隐私优先
- **严格数值与锚点溯源**：卡片中的关键数字与出处经后端校验，点击即可精准跳回左栏原文段落、公式或表格单元格。
- **数据留在本地**：论文原文、解析结果、SQLite 数据库与阅读状态均保存在本机；模型 API 密钥仅存于用户本机配置目录，外发前可查看透明的数据发送说明。

---

## 目录结构

```text
.
├── backend/          # FastAPI + SQLite + 结构解析 + 卡片核验 + 自适应规划器
├── frontend/         # React 19 + Vite + TypeScript + KaTeX + PDF.js + PWA
├── desktop/          # Electron 主进程、服务守护及三端打包配置
├── start.sh          # 一键网页版启动脚本
├── start-app.sh      # macOS 和 Linux 源码开发入口
└── README.md
```

---

## 快速开始

### 安装桌面版

在 [GitHub Releases](https://github.com/Sicheng-YUE/Peruse/releases) 选择带安装包的版本，下载后对照同一版本的 `SHA256SUMS`。2.3 构建目标如下。

| 系统 | 文件 | 安装 |
|---|---|---|
| Ubuntu / Debian x64 | `peruse_2.3.1_amd64.deb` | 在软件安装器中打开，或执行 `sudo apt install ./peruse_2.3.1_amd64.deb` |
| Windows x64 | `Peruse-Setup-2.3.1-x64.exe` | 运行安装向导 |
| macOS Apple Silicon | `Peruse-2.3.1-arm64.dmg` | 打开磁盘映像，将应用拖到“应用程序” |

安装版内置 Python、Docling、CPU 推理库、基础版面及表格模型、RapidOCR 和预构建界面。数字 PDF 与扫描 PDF 的基础解析可离线运行。DOCX 转 PDF 仍需 LibreOffice，arXiv 下载与在线模型调用需要相应服务。大型公式增强权重不随包分发。未签名或未公证的构建可能被系统拦截。

新用户从空书库开始。默认数据保存在用户主目录下的 `~/.local/share/peruse`。仅在新目录不存在且发现旧版 Xunwen 数据库时，桌面版会询问是否复制旧书库。请先退出旧版，复制过程保留原目录，密钥需要重新配置。已有两套目录时不会合并。退出前无需手动关闭服务，在 macOS 上请使用退出应用菜单或 ⌘Q。

### 本地服务诊断

桌面版优先监听 `127.0.0.1:18780`，冲突时保存系统分配的备用端口。API 进程、导入及 AI 工作进程随应用启动和退出。请避免在同一书库同时启动桌面版和网页版。诊断日志 `runtime.log` 位于 Electron 用户目录中，默认 Linux 为 `~/.config/Peruse`，macOS 为 `~/Library/Application Support/Peruse`，Windows 为 `%APPDATA%\Peruse`。日志记录启动阶段、异常类型与退出码。报告故障前请检查内容，切勿附上密钥文件或整个数据目录。

### 从源码运行

仅源码开发需要 Python 3.12 或 3.13、uv、Node.js 22.12+ 和 Corepack。前端及桌面目录分别固定 pnpm 版本。下面的 Shell 命令适用于 Linux 和 macOS。

#### 桌面模式

```bash
chmod +x start-app.sh
./start-app.sh
```

桌面客户端启动时会自动检查并拉起本地 Python 后端，退出应用时自动回收子进程；同时保留独立窗口体验、记忆窗口尺寸与系统原生菜单。

#### 网页版

```bash
chmod +x start.sh
./start.sh
```

默认将在 `http://127.0.0.1:18780/` 启动本地服务（可通过 `PERUSE_PORT=18785 ./start.sh` 指定端口），浏览器地址栏亦支持 PWA 一键安装。

#### 手动开发

```bash
# 1. 安装后端依赖
cd backend
uv sync

# 2. 构建前端
cd ../frontend
corepack pnpm install
corepack pnpm build

# 3. 启动服务
cd ../backend
.venv/bin/python -m peruse.launcher start --port 18780
```

### 配置模型服务（AI 导读与自适应定制）
- 启动后点击右上角 **设置图标**，即可在界面中配置 OpenAI / Anthropic / DeepSeek / Gemini 或本地 Ollama 模型；
- 密钥安全保存在本机配置目录（如 `~/.config/peruse/secrets.env`），不会写入项目仓库。
- 未配置模型时，PDF / 排版原文阅读、目录导航、章节热力条与基础结构解析仍可离线正常使用。

---

## 运行测试

```bash
# 后端核心测试
cd backend
.venv/bin/python -m pytest -q

# 前端类型检查与生产构建
cd ../frontend
corepack pnpm build
```

## 构建与发布

在对应操作系统的干净工作区执行。构建时需要联网下载锁定依赖和模型。以下为 Linux 的命令示例。

```bash
corepack enable
(cd frontend && pnpm install --frozen-lockfile && pnpm build)
(cd desktop && pnpm install --frozen-lockfile)
export PERUSE_STAGE="$(mktemp -d)/stage"
python3 scripts/build_runtime.py "$PERUSE_STAGE"
python3 scripts/verify_release.py "$PERUSE_STAGE"
(cd desktop && pnpm run pack --linux --x64)
python3 scripts/verify_release.py desktop/dist/linux-unpacked/resources --installer desktop/dist/*.deb
desktop/dist/linux-unpacked/resources/runtime/bin/python3.12 -IBu scripts/smoke_runtime.py desktop/dist/linux-unpacked/resources
```

`scripts/models.json` 固定 Docling Heron 与 TableFormer Accurate 的版本及 SHA-256。构建只读取清单中的模型文件。基础 OCR 权重来自锁定的 RapidOCR 发行包。测试文档由程序在临时目录生成。

[构建工作流](.github/workflows/release.yml) 支持手动运行，产物保留 7 天。推送与三处版本号一致的 `v*` 标签时，三个原生平台各自构建并测试包内运行时。只有全部成功才创建 Release 和上传校验值。手动构建不会发布。工作流不包含证书。macOS 签名与公证使用仓库 Secrets 中的 `MAC_CERTIFICATE`、`MAC_CERTIFICATE_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`。Windows 签名使用 `WINDOWS_CERTIFICATE`、`WINDOWS_CERTIFICATE_PASSWORD`。

发布前还应在对应桌面验证窗口启动、阅读位置、退出清理和系统签名状态。工作流的运行时测试覆盖数据库初始化、端口冲突、worker 恢复、数字 PDF、扫描 PDF 及退出清理。
