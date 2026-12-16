'use strict'
const path = require('node:path')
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
    target: ['dmg'], icon: 'assets/icon.png', category: 'public.app-category.education',
    artifactName: 'Peruse-${version}-${arch}.${ext}',
    ...(process.env.CSC_LINK ? { hardenedRuntime: true, notarize: true } : { identity: '-' }),
  },
  win: { target: ['nsis'], icon: 'assets/icon.png', artifactName: 'Peruse-Setup-${version}-${arch}.${ext}' },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true, deleteAppDataOnUninstall: false },
}
