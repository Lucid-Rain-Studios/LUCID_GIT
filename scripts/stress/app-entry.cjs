// Boots the real main process of LUCID_STRESS_ROOT with its own user data, no
// updater, no toasts and no focus stealing, and records scans and loop stalls.
const { app, BrowserWindow, Notification } = require('electron')
const path = require('node:path')
const root = process.env.LUCID_STRESS_ROOT
app.setPath('userData', process.env.LUCID_STRESS_USER_DATA)
Object.defineProperty(app, 'isPackaged', { value: true })
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('js-flags', '--expose-gc')
Notification.isSupported = () => false
BrowserWindow.prototype.show = function () { this.setPosition(-4000, 100); this.showInactive() }
const { autoUpdater } = require(require.resolve('electron-updater', { paths: [root] }))
autoUpdater.checkForUpdates = async () => null
autoUpdater.downloadUpdate = async () => []

const stress = global.stress = { scans: [], maxLagMs: 0, lags: [], errors: [] }
let due = performance.now() + 50
setInterval(() => {
  const lag = performance.now() - due
  if (lag > stress.maxLagMs) stress.maxLagMs = lag
  if (lag > 200) stress.lags.push(Math.round(lag))
  due = performance.now() + 50
}, 50)
process.on('unhandledRejection', error => stress.errors.push(String(error)))

const { gitService } = require(path.join(root, 'dist-electron/services/GitService'))
const scan = gitService.scanStatus.bind(gitService)
gitService.scanStatus = async (repoPath, source) => {
  const record = { source, at: Date.now(), ms: 0, ok: false }
  stress.scans.push(record)
  try { const files = await scan(repoPath, source); record.ok = true; return files }
  finally { record.ms = Date.now() - record.at }
}
require(path.join(root, 'dist-electron/main.js'))
