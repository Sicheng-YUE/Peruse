'use strict'

const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const readline = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')

const reasons = {
  'missing-frontend': '界面资源不完整，请重新安装。',
  'library-busy': '书库正由另一个本地服务使用，请先退出该服务。',
  'copy-library': '复制旧书库未完成。请关闭旧版循文并检查可用磁盘空间。',
  bound: '已分配本机端口',
  database: '正在初始化书库，请检查磁盘空间和目录写入权限。',
  worker: '正在启动解析进程',
  blocked: '上次解析未能安全恢复。已保留书库及临时文件。',
  failed: '解析进程反复退出，请检查诊断日志。',
  starting: '正在启动本地服务',
}

function probe(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ready', agent: false }, res => {
      let body = ''
      res.on('data', chunk => {
        body += chunk
        if (body.length > 4096) req.destroy()
      })
      res.on('error', () => resolve(null))
      res.on('end', () => {
        try { resolve(JSON.parse(body)) } catch { resolve(null) }
      })
    })
    const timer = setTimeout(() => req.destroy(), 1800)
    req.on('close', () => { clearTimeout(timer); resolve(null) })
    req.on('error', () => resolve(null))
  })
}

class Runtime {
  constructor(app, onReady, onFailure) {
    this.app = app
    this.onReady = onReady
    this.onFailure = onFailure
    this.logFile = path.join(app.getPath('userData'), 'runtime.log')
    this.portFile = path.join(app.getPath('userData'), 'port.json')
    this.port = Number(process.env.PERUSE_PORT || 18780)
    if (!process.env.PERUSE_PORT) {
      try { this.port = JSON.parse(fs.readFileSync(this.portFile, 'utf8')).port } catch {}
    }
    if (!Number.isInteger(this.port) || this.port < 1024 || this.port > 65535) this.port = 18780
    this.stopping = false
    this.failures = []
  }

  log(event) {
    // Deliberately exclude command lines, environment values and raw stderr.
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true })
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > 512000) {
        fs.renameSync(this.logFile, this.logFile + '.old')
      }
      fs.appendFileSync(this.logFile, new Date().toISOString() + ' ' + event + '\n', { mode: 0o600 })
    } catch {}
  }

  async closeChild(child) {
    if (!child || child.closed) return
    child.stdin.end()
    const timeout = setTimeout(() => { if (!child.closed) child.kill('SIGKILL') }, 18000)
    await child.finished
    clearTimeout(timeout)
  }

  async stop() {
    this.stopping = true
    await this.closeChild(this.child)
  }

  start() {
    if (!this.running) {
      this.running = this.supervise().finally(() => { this.running = null })
    }
    return this.running
  }

  async supervise() {
    while (!this.stopping) {
      try {
        await this.run()
      } catch (err) {
        await this.closeChild(this.child)
        if (this.stopping) return
        this.failures = this.failures.filter(t => Date.now() - t < 120000)
        this.failures.push(Date.now())
        this.log('failure ' + (err.code || this.stage))
        if (err.fatal || this.failures.length > 3) {
          this.onFailure(err.message, this.logFile)
          return
        }
        await delay(1000 * 2 ** (this.failures.length - 1))
      }
    }
  }

  async run() {
    const bundled = this.app.isPackaged
    const root = bundled ? process.resourcesPath : path.resolve(__dirname, '..')
    const backend = path.join(root, 'backend')
    const win = process.platform === 'win32'
    const python = bundled
      ? path.join(root, 'runtime', win ? 'python.exe' : 'bin/python3.12')
      : process.env.PERUSE_PYTHON || path.join(backend, '.venv', win ? 'Scripts/python.exe' : 'bin/python')
    this.stage = 'starting'
    if (!fs.existsSync(python) || !fs.existsSync(path.join(backend, 'peruse', 'launcher.py'))) {
      throw Object.assign(new Error(bundled ? '本地运行时缺失，请重新安装。' : '开发环境未准备好，请先执行 uv sync。'), { fatal: true })
    }
    const id = randomUUID()
    const env = { ...process.env, PERUSE_DESKTOP: '1', PERUSE_COPY_LEGACY: this.copyLegacy ? '1' : '0', PERUSE_BUNDLED: bundled ? '1' : '0' }
    if (bundled) {
      Object.assign(env, { PERUSE_MODEL_DIR: path.join(root, 'models'), HF_HUB_OFFLINE: '1',
        HF_HUB_DISABLE_TELEMETRY: '1', TOKENIZERS_PARALLELISM: 'false' })
    }
    const options = bundled ? ['-IBu', '-X', 'utf8'] : ['-u']
    const child = spawn(python, [...options, '-m', 'peruse.launcher', '_serve', '--port', String(this.port),
      '--instance', id], { cwd: backend, env, windowsHide: true, stdio: 'pipe' })
    this.child = child
    this.log('starting ' + this.app.getVersion() + ' ' + process.platform + ' ' + process.arch)
    child.stdin.on('error', () => {})
    child.on('error', err => { this.log('spawn ' + err.code) })
    child.finished = new Promise(resolve => child.once('close', (code, signal) => {
      child.closed = true
      this.log('exit ' + (signal || code))
      resolve()
    }))
    let port
    let deadline = Date.now() + 30000
    const limit = Date.now() + (this.copyLegacy ? 1800000 : 120000)
    const lines = readline.createInterface({ input: child.stdout })
    lines.on('line', line => {
      if (!line.startsWith('PERUSE ') || this.child !== child) return
      try {
        const msg = JSON.parse(line.slice(7))
        if (!/^[a-z-]{1,40}$/.test(msg.stage)) return
        this.stage = msg.stage
        if (msg.stage === 'bound') port = msg.port
        this.log(this.stage + (msg.stage === 'bound' ? ' ' + port : ''))
        deadline = msg.stage === 'copy-library' ? limit : Math.min(limit, Date.now() + (msg.stage === 'database' ? 75000 : 45000))
      } catch {}
    })
    readline.createInterface({ input: child.stderr }).on('line', line => {
      const match = line.match(/^([A-Za-z.]+(?:Error|Exception)):/)
      if (match) this.log('python ' + match[1])
    })
    let online = false
    let misses = 0
    while (!this.stopping) {
      if (child.closed || (!online && Date.now() >= deadline)) {
        const message = reasons[this.stage] || '本地服务意外退出'
        throw Object.assign(new Error(message + (child.closed ? '（进程退出）' : '（等待超时）')),
          { fatal: ['library-busy', 'missing-frontend', 'copy-library'].includes(this.stage) })
      }
      const state = port && await probe(port)
      if (this.stopping) return
      if (state && (state.instance_id !== id || state.version !== this.app.getVersion())) {
        throw Object.assign(new Error('本地服务身份或版本不匹配，请重新启动应用。'), { fatal: true })
      }
      if (state?.instance_id === id && state.app === 'peruse' && state.version === this.app.getVersion()) {
        misses = 0
        if (['failed', 'blocked'].includes(state.worker)) {
          throw Object.assign(new Error(reasons[state.worker]), { fatal: true })
        }
        if (state.ready && !online) {
          this.port = port
          try { fs.writeFileSync(this.portFile, JSON.stringify({ port })) } catch {}
          online = true
          this.stage = 'online'
          this.log('ready ' + port)
          await this.onReady('http://127.0.0.1:' + port + '/')
        }
      } else if (online && ++misses >= 4) {
        throw new Error('本地服务连续无响应')
      }
      await new Promise(resolve => {
        const wake = () => {
          clearTimeout(timer)
          child.off('close', wake)
          resolve()
        }
        const timer = setTimeout(wake, online ? 5000 : 200)
        child.once('close', wake)
      })
    }
  }
}

module.exports = { Runtime }
