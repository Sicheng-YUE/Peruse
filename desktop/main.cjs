/**
 * Peruse · 循文 Desktop Shell (Electron)
 *
 * - 自动检测本机是否已有运行中的 Peruse 后端；若无，自动以后台子进程拉起本地 Python FastAPI 服务
 * - 退出 App 时自动优雅清理自身拉起的后端进程（不干扰外部已启动的独立服务）
 * - 单实例锁、记忆窗口尺寸位置、原生中文菜单、外部链接交由系统浏览器打开
 */

'use strict'

const { app, BrowserWindow, Menu, dialog, nativeTheme, shell } = require('electron')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')

const REPO_ROOT = path.resolve(__dirname, '..')
const BACKEND_DIR = path.join(REPO_ROOT, 'backend')
const ICON_PATH = path.join(__dirname, 'assets', 'icon.png')
const DEFAULT_PORT = Number(process.env.PERUSE_PORT || 18780)

let mainWindow = null
let backendProc = null
let ownedBackend = false
let activeUrl = null

app.setName('Peruse')

// 单实例保护：重复点击图标时聚焦已有窗口
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState() {
  try {
    const raw = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'))
    if (raw && typeof raw.width === 'number' && typeof raw.height === 'number') {
      return {
        width: Math.max(960, Math.min(2600, raw.width)),
        height: Math.max(640, Math.min(1800, raw.height)),
        x: typeof raw.x === 'number' ? raw.x : undefined,
        y: typeof raw.y === 'number' ? raw.y : undefined,
        maximized: Boolean(raw.maximized),
      }
    }
  } catch {
    // ignore first launch
  }
  return { width: 1420, height: 900, maximized: false }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return
  try {
    const maximized = win.isMaximized()
    const bounds = maximized ? win.getNormalBounds() : win.getBounds()
    fs.writeFileSync(
      windowStatePath(),
      JSON.stringify({ ...bounds, maximized }, null, 2),
      'utf8',
    )
  } catch {
    // ignore write failures
  }
}

function checkHealth(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/health', timeout: timeoutMs },
      (res) => {
        let body = ''
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body)
            resolve(res.statusCode === 200 && parsed && parsed.app === 'peruse')
          } catch {
            resolve(false)
          }
        })
      },
    )
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
  })
}

function findFreePort(startPort) {
  return new Promise((resolve, reject) => {
    let port = startPort
    const tryNext = () => {
      if (port > startPort + 40) {
        reject(new Error('找不到可用的本机端口'))
        return
      }
      const srv = net.createServer()
      srv.unref()
      srv.on('error', () => {
        port += 1
        tryNext()
      })
      srv.listen(port, '127.0.0.1', () => {
        const chosen = srv.address().port
        srv.close(() => resolve(chosen))
      })
    }
    tryNext()
  })
}

function resolvePythonExecutable() {
  if (process.env.PERUSE_PYTHON && fs.existsSync(process.env.PERUSE_PYTHON)) {
    return process.env.PERUSE_PYTHON
  }
  const winPy = path.join(BACKEND_DIR, '.venv', 'Scripts', 'python.exe')
  const unixPy = path.join(BACKEND_DIR, '.venv', 'bin', 'python')
  if (process.platform === 'win32' && fs.existsSync(winPy)) return winPy
  if (fs.existsSync(unixPy)) return unixPy
  return process.platform === 'win32' ? 'python' : 'python3'
}

async function ensureBackendRunning() {
  // 1. 优先复用已在默认端口健康运行的 Peruse 服务
  if (await checkHealth(DEFAULT_PORT, 900)) {
    ownedBackend = false
    return `http://127.0.0.1:${DEFAULT_PORT}/`
  }

  // 2. 自动挑选空闲端口并拉起本地后端
  const port = await findFreePort(DEFAULT_PORT)
  const python = resolvePythonExecutable()
  const env = {
    ...process.env,
    PERUSE_PORT: String(port),
    PYTHONUNBUFFERED: '1',
  }

  backendProc = spawn(
    python,
    [
      '-m',
      'peruse.launcher',
      '_serve',
      '--port',
      String(port),
      '--instance',
      `desktop-${Date.now()}`,
    ],
    {
      cwd: BACKEND_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  ownedBackend = true

  let stderrTail = ''
  backendProc.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-1200)
  })

  // 等待 /api/health 就绪（最多 20 秒）
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (backendProc.exitCode !== null) {
      throw new Error(`本地后端启动失败（退出码 ${backendProc.exitCode}）：\n${stderrTail}`)
    }
    if (await checkHealth(port, 800)) {
      return `http://127.0.0.1:${port}/`
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`等待本地后端就绪超时（port ${port}）。\n${stderrTail}`)
}

function stopOwnedBackend() {
  if (!ownedBackend || !backendProc || backendProc.killed) return
  try {
    backendProc.kill('SIGTERM')
  } catch {
    // ignore
  }
  ownedBackend = false
  backendProc = null
}

function buildAppMenu() {
  const isMac = process.platform === 'darwin'
  const template = [
    ...(isMac
      ? [
          {
            label: 'Peruse',
            submenu: [
              { role: 'about', label: '关于 Peruse' },
              { type: 'separator' },
              { role: 'hide', label: '隐藏 Peruse' },
              { role: 'hideOthers', label: '隐藏其他' },
              { role: 'unhide', label: '全部显示' },
              { type: 'separator' },
              { role: 'quit', label: '退出 Peruse' },
            ],
          },
        ]
      : []),
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新页面' },
        { role: 'forceReload', label: '强制刷新' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
        ...(process.env.PERUSE_DESKTOP_DEV === '1'
          ? [{ type: 'separator' }, { role: 'toggleDevTools', label: '开发者工具' }]
          : []),
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭窗口' },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function createMainWindow() {
  const st = loadWindowState()
  const bg = nativeTheme.shouldUseDarkColors ? '#0D1210' : '#F6F3EC'

  mainWindow = new BrowserWindow({
    width: st.width,
    height: st.height,
    x: st.x,
    y: st.y,
    minWidth: 960,
    minHeight: 620,
    title: 'Peruse · 循文',
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    backgroundColor: bg,
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  if (st.maximized) mainWindow.maximize()

  mainWindow.on('close', () => saveWindowState(mainWindow))
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // 外部链接统一用系统浏览器打开，保持桌面阅读器专注
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith('http://127.0.0.1:')) {
      void shell.openExternal(url)
      return { action: 'deny' }
    }
    return { action: 'allow' }
  })

  // 先显示纸墨启动屏，后台同步就绪后端
  await mainWindow.loadFile(path.join(__dirname, 'loading.html'))

  try {
    activeUrl = await ensureBackendRunning()
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(activeUrl)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.webContents.executeJavaScript(
        `document.getElementById('status').textContent = ${JSON.stringify('启动失败：' + msg.slice(0, 180))}`,
      )
    }
    dialog.showErrorBox(
      'Peruse 桌面端启动失败',
      `${msg}\n\n请确认已完成后端依赖安装（cd backend && uv sync）与前端构建（cd frontend && corepack pnpm build）。`,
    )
  }
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  }
})

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock && fs.existsSync(ICON_PATH)) {
    app.dock.setIcon(ICON_PATH)
  }
  buildAppMenu()
  void createMainWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow()
    }
  })
})

app.on('before-quit', () => {
  stopOwnedBackend()
})

app.on('window-all-closed', () => {
  stopOwnedBackend()
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
