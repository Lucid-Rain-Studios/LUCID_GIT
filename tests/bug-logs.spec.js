const { test, expect, chromium } = require('@playwright/test')
const fs = require('fs'), os = require('os'), path = require('path'), esbuild = require('esbuild')

test('Session limits select the newest sessions for display and saved files', async () => {
  const { logService } = require('../dist-electron/services/LogService')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-log-sessions-'))
  const sessions = Array.from({ length: 5 }, (_, index) => ({
    id: `past-${index}`, startedAt: `2026-12-0${index + 1}T00:00:00Z`, platform: 'test',
    entries: [{ ts: `2026-12-0${index + 1}T00:00:00Z`, level: 'INFO', source: 'test', message: `past-session-${index}` }],
  }))
  fs.writeFileSync(path.join(dir, 'lucid-git-logs.json'), JSON.stringify({ sessions }))
  logService.init(dir, 'session-selection-test')
  try {
    for (const count of [1, 3, 5]) {
      const text = logService.getFormattedText(count)
      expect(text.match(/ SESSION /g)).toHaveLength(count)
      expect(text).toContain('session-selection-test')
      expect(text).not.toContain(`past-session-${5 - count}`)
      if (count > 1) expect(text).toContain(`past-session-${6 - count}`)
      const file = path.join(dir, `export-${count}.txt`)
      logService.saveToFile(file, count)
      expect(fs.readFileSync(file, 'utf8')).toBe(text)
    }
    for (const invalid of [0, -1, NaN, Infinity]) {
      expect(logService.getFormattedText(invalid).match(/ SESSION /g)).toHaveLength(1)
    }
    expect(logService.getFormattedText(99).match(/ SESSION /g)).toHaveLength(5)
    await logService.clear()
    expect(logService.getFormattedText(5).match(/ SESSION /g)).toHaveLength(1)
  } finally { logService.endSession() }
})

test('Clear persists empty history, retains new entries and survives reload', async () => {
  const { logService } = require('../dist-electron/services/LogService')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-log-clear-'))
  logService.init(dir, '1.4.0-diagnostic')
  expect(logService.getFormattedText()).toContain('Lucid Git 1.4.0-diagnostic')
  logService.error('test', 'old authentication failed')
  const clearing = logService.clear()
  logService.info('test', 'new entry')
  await clearing
  expect(logService.getFormattedText()).not.toContain('old authentication failed')
  expect(logService.getFormattedText()).toContain('new entry')
  expect(logService.getSuggestion()).toBeNull()
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'lucid-git-logs.json'), 'utf8')).sessions[0].entries).toEqual([])
  logService.endSession()
  logService.init(dir)
  expect(logService.getFormattedText()).not.toContain('old authentication failed')
  expect(logService.getFormattedText()).toContain('new entry')
  logService.endSession()
})

test('Copy and Clear show confirmed outcomes and retain logs on failure', async () => {
  const root = path.join(__dirname, '..')
  const built = await esbuild.build({ bundle: true, write: false, jsx: 'automatic',
    stdin: { contents: "import React from 'react'; import {createRoot} from 'react-dom/client'; import {BugLogsPanel} from './src/components/logs/BugLogsPanel'; createRoot(document.getElementById('mount')).render(<BugLogsPanel/>);", resolveDir: root, loader: 'jsx' },
    plugins: [{ name: 'mock-ipc', setup(build) {
      build.onResolve({ filter: /^@\/ipc$/ }, () => ({ path: 'ipc', namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export const ipc={logGetText:async count=>{window.requestedCount=count;if(window.delayLoad)await new Promise(resolve=>window.finishLoad=resolve);return window.logsByCount?.[count]??window.logs},logGetSuggestion:async()=>null,logClear:async()=>{if(window.failClear)throw Error('disk unavailable');window.logs='';window.logsByCount=null},logSaveDialog:async count=>{window.savedCount=count;return 'selected-logs.txt'}};`, loader: 'js' }))
    } }],
  })
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  const browser = await chromium.launch({ headless: true, ...(fs.existsSync(chrome) ? { executablePath: chrome } : {}) })
  try {
    const page = await browser.newPage()
    await page.setContent('<div id="mount" style="height:600px"></div>')
    await page.evaluate(() => {
      window.logs = 'first line\nsecond line'
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { if(window.failCopy) throw Error('denied'); window.copied = text } }, configurable: true })
    })
    await page.addScriptTag({ content: built.outputFiles[0].text })
    const sessionPicker = page.getByRole('combobox', { name: 'Number of log sessions' })
    await expect(sessionPicker).toHaveValue('1')
    await page.getByRole('button', { name: 'Copy logs', exact: true }).click()
    await expect(page.getByRole('status')).toHaveText('Logs copied.')
    expect(await page.evaluate(() => window.copied)).toBe('first line\nsecond line')
    expect(await page.evaluate(() => window.requestedCount)).toBe(1)
    await page.getByRole('button', { name: 'Save log as .txt', exact: true }).click()
    expect(await page.evaluate(() => window.savedCount)).toBe(1)
    await page.evaluate(() => { window.logsByCount = { 3: 'older session\nprevious session\ncurrent session' }; window.delayLoad = true })
    await sessionPicker.selectOption('3')
    await expect(page.getByRole('button', { name: 'Copy logs', exact: true })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Save log as .txt', exact: true })).toBeDisabled()
    await page.waitForFunction(() => typeof window.finishLoad === 'function')
    await page.evaluate(() => { window.delayLoad = false; window.finishLoad() })
    await expect(page.locator('pre')).toHaveText('older session\nprevious session\ncurrent session')
    await page.getByRole('button', { name: 'Copy logs', exact: true }).click()
    expect(await page.evaluate(() => window.copied)).toBe('older session\nprevious session\ncurrent session')
    await page.getByRole('button', { name: 'Save log as .txt', exact: true }).click()
    expect(await page.evaluate(() => window.savedCount)).toBe(3)
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(sessionPicker).toBeEnabled()
    expect(await page.evaluate(() => window.requestedCount)).toBe(3)
    await sessionPicker.selectOption('1')
    await expect(page.locator('pre')).toHaveText('first line\nsecond line')
    await page.evaluate(() => { window.failCopy = true; window.failClear = true })
    await page.getByRole('button', { name: 'Copy logs', exact: true }).click()
    await expect(page.getByRole('status')).toContainText('Could not copy logs')
    await page.getByRole('button', { name: 'Clear logs', exact: true }).click()
    await expect(page.getByRole('status')).toContainText('Could not clear logs')
    await expect(page.locator('pre')).toHaveText('first line\nsecond line')
    await page.evaluate(() => { window.failClear = false })
    await page.getByRole('button', { name: 'Clear logs', exact: true }).click()
    await expect(page.getByRole('status')).toHaveText('Logs cleared.')
    await expect(page.locator('pre')).toHaveText('(no log entries yet)')
  } finally { await browser.close() }
})
