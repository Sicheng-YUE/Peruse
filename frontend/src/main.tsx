import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { App } from './App'
import { createApiClient, currentApiMode } from './api'
import { createGuideClient } from './guide'
import { createProfileClient } from './profile'
import { perfStart } from './lib/perf'
import { parseRoute } from './lib/route'
import { createQaClient } from './qa'

const mode = currentApiMode()

// 整页刷新或直接打开论文链接：从导航起点（0）起算首个可读画面与阅读位置恢复
{
  const initial = parseRoute(window.location.hash)
  if (initial.name === 'library') perfStart('app-start', { from: 0, detail: { entry: 'load' } })
  if (initial.name === 'reader') {
    perfStart('first-readable', { from: 0, detail: { view: initial.view ?? 'default', entry: 'load' } })
    if (initial.view !== 'panorama') perfStart('resume', { from: 0 })
  }
}

void Promise.all([
  createApiClient(mode),
  createGuideClient(mode),
  createProfileClient(mode),
  createQaClient(mode),
]).then(([client, guideClient, profileClient, qaClient]) => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App
        client={client}
        guideClient={guideClient}
        profileClient={profileClient}
        qaClient={qaClient}
        apiMode={mode}
      />
    </StrictMode>,
  )
})
