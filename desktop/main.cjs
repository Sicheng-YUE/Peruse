/**
 * Peruse · 循文 Desktop Shell (Electron)
 *
 * - 启动并守护当前实例独占的本地 Python FastAPI 服务
 * - 退出 App 时自动优雅清理自身拉起的后端进程（不干扰外部已启动的独立服务）
 * - 单实例锁、记忆窗口尺寸位置、原生中文菜单、外部链接交由系统浏览器打开
 */

'use strict'

const { app, BrowserWindow, Menu, dialog, nativeTheme, shell } = require('electron')
const { Runtime } = require('./runtime-manager.cjs')
const fs = require('node:fs')
const path = require('node:path')
const ICON_PATH = path.join(__dirname, 'assets', 'icon.png')
let mainWindow = null
let runtime
let quitting = false
let activeUrl = null

app.setName('Peruse')

// 单实例保护：重复点击图标时聚焦已有窗口
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
  return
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

  if (activeUrl) await mainWindow.loadURL(activeUrl)
  void runtime.start()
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
  runtime = new Runtime(app, async url => {
    activeUrl = url
    const win = mainWindow
    if (!win || win.isDestroyed()) return
    const current = win.webContents.getURL()
    if (current.startsWith(url)) return
    const route = current.startsWith('http://127.0.0.1:') ? new URL(current) : null
    await win.loadURL(route ? new URL(route.pathname + route.search + route.hash, url).href : url)
    runtime.log('window-loaded')
  }, (message, log) => {
    activeUrl = null
    dialog.showErrorBox('循文桌面端启动失败', message + '\n诊断日志位于 ' + log)
    app.quit()
  })
  const share = path.join(app.getPath('home'), '.local', 'share')
  if (!process.env.PERUSE_DATA_DIR && !fs.existsSync(path.join(share, 'peruse')) &&
      fs.existsSync(path.join(share, 'xunwen', 'xunwen.sqlite3'))) {
    const choice = dialog.showMessageBoxSync({
      type: 'question', buttons: ['复制旧书库', '使用空书库', '退出'], cancelId: 2,
      message: '发现旧版循文书库',
      detail: '复制前请退出旧版循文。原书库会保留，模型密钥不会复制。',
    })
    if (choice === 2) { app.quit(); return }
    runtime.copyLegacy = choice === 0
  }
  buildAppMenu()
  void createMainWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow()
    }
  })
})

app.on('before-quit', event => {
  if (quitting || !runtime) return
  event.preventDefault()
  quitting = true
  void runtime.stop().finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
