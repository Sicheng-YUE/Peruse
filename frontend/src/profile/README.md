# F4-a 研究画像（前端）

契约：`docs/spec/api-f4.md`（f4/backend @ 21cd030）。规格：`docs/spec/v0.1-f2-f4-spec.md`「F4-a」；信息架构：调研报告 §4、§5.2。

## 结构

| 文件 | 作用 |
| --- | --- |
| `types.ts` / `contract.ts` | 契约类型与运行时形状校验 |
| `http.ts` | `HttpProfileClient`，每个成功响应都按契约校验 |
| `mock.ts` | 内存 mock（只在开发模式动态导入，生产构建不包含） |
| `ProfilePage.tsx` | 「我的研究画像」页：左侧档案列表，右侧导入条与结构化编辑区 |
| `ImportBar.tsx` | 三种导入：自然语言描述（50–300 字）/ 上传论文·简历·开题报告 / 只读同步 PaperLibrary |
| `MergeDiffDrawer.tsx` | 合并审阅抽屉：逐项勾选候选再合入 |
| `ActiveProfileBar.tsx` | 论文库顶部的当前画像状态条与切换 |
| `useProfileEditor.ts` | 编辑队列：界面先显示，PATCH 串行提交（每次带最新修订号），冲突时重新读取 |

## 交互约定

- 手写条目默认置顶；置顶条目要先取消置顶才能删除。改外部条目的文字后它变成手写条目并置顶（与后端规则一致）。
- 来源按钮一键隐藏某个来源：条目仍显示（划线芯片 + “已随来源隐藏”），但不参与生成，随时可恢复。
- 合并审阅：`add` 默认勾选；`replace` 需要明确勾选并显示原值 → 新值；`skip`（重复 / 受保护）禁止勾选并说明原因；单值字段同时最多选一项。
- PaperLibrary 目录由后端环境变量 `PERUSE_PAPERLIBRARY_DIR` 配置，前端不传路径；目录不存在或不可读时显示 `PAPERLIBRARY_DIR_MISSING` 提示，目录存在但索引/入口缺失时显示 `PAPERLIBRARY_UNAVAILABLE` 提示，页面照常可用。
- 本阶段不接导览生成。

## Mock 演示错误态（`pnpm dev:mock`）

- 自然语言描述含「模型失败」→ `PROFILE_MODEL_FAILED`；含「未配置」→ `PROFILE_MODEL_UNAVAILABLE`
- 上传文件名含 `broken` → `PARSE_FAILED`；非 .pdf/.docx/.md → 本地预检拦截
- 控制台执行 `localStorage.setItem('peruse.mock.paperLibrary.v1', 'missing')` 后刷新 → PaperLibrary 目录缺失（`PAPERLIBRARY_DIR_MISSING`）；
  设为 `no-start-here` → 普通同步可用、深度提炼报 `PAPERLIBRARY_UNAVAILABLE`；
  设为 `no-notes` → 深度提炼返回空关注维度，并用批次 `notice` 说明未找到任何可读取的 `notes.md`
- 档案「探索：LLM Agent 评测」的阅读级别来自简历且未置顶，用自然语言描述导入可看到 `replace` 候选
