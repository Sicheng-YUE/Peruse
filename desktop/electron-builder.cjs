'use strict'
const path = require('node:path')
// GitHub Actions expands unset signing secrets to empty strings. The builder
// resolves an empty certificate path to the working directory.
for (const name of ['CSC_LINK', 'WIN_CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD',
  'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
  if (!process.env[name]?.trim()) delete process.env[name]
}
const stage = process.env.PERUSE_STAGE
if (!stage || !path.isAbsolute(stage)) throw Error('Set PERUSE_STAGE to the absolute clean build directory')

module.exports = {
  appId: 'io.github.sicheng-yue.peruse',
  productName: 'Peruse',
  asar: true,
  npmRebuild: false,
  directories: { output: process.env.PERUSE_OUTPUT || 'dist' },
  files: ['main.cjs', 'runtime-manager.cjs', 'loading.html', 'assets/icon.png', 'assets/icon.svg', 'package.json'],
  extraResources: ['runtime', 'models', 'backend', 'frontend'].map(to => ({ from: path.join(stage, to), to })),
  linux: {
    syncDesktopName: true, target: ['deb'], icon: 'assets/icon.png', category: 'Education',
    executableName: 'peruse', artifactName: 'peruse_${version}_amd64.${ext}',
    maintainer: 'Sicheng-YUE <Sicheng-YUE@users.noreply.github.com>',
  },
  mac: {
    signIgnore: ['/Contents/Resources/(models|frontend)/', '[.](onnx|safetensors|ttf|woff2?|png|jpg|zip|gz|a)$'],
    target: ['dmg'], icon: 'assets/icon.png', category: 'public.app-category.education',
    artifactName: 'Peruse-${version}-${arch}.${ext}',
    ...(process.env.CSC_LINK ? { hardenedRuntime: true, notarize: true } : { identity: '-', hardenedRuntime: false, notarize: false }),
  },
  win: { target: ['nsis'], icon: 'assets/icon.png', artifactName: 'Peruse-Setup-${version}-${arch}.${ext}' },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true, deleteAppDataOnUninstall: false },
}
