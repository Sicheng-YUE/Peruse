// 首帧前套用已保存主题，避免闪烁；与 src/theme/theme.ts 的键名与默认值一致。
// 独立文件而不是 index.html 内联脚本：后端托管时可用不含 'unsafe-inline' 的 CSP（script-src 'self'）。
// 普通同步脚本（非 module、非 defer），在首帧前执行。src/theme/theme.test.tsx 会检查它与 theme.ts 一致。
;(function () {
  var appearance = 'system'
  try {
    var raw = window.localStorage.getItem('peruse.theme.v2') || window.localStorage.getItem('peruse.theme.v1')
    if (raw) {
      var p = JSON.parse(raw)
      if (p && (p.appearance === 'light' || p.appearance === 'dark' || p.appearance === 'system')) {
        appearance = p.appearance
      }
    }
  } catch (e) {}
  var dark = appearance === 'dark'
  if (appearance === 'system') {
    try {
      dark = window.matchMedia('(prefers-color-scheme: dark)').matches
    } catch (e) {}
  }
  var root = document.documentElement
  root.removeAttribute('data-style')
  root.setAttribute('data-theme', dark ? 'dark' : 'light')
  root.style.colorScheme = dark ? 'dark' : 'light'
})()
