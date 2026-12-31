const { test, expect } = require('@playwright/test')
const fs = require('fs'), path = require('path')
const src = path.join(__dirname, '../../src')
const files = fs.readdirSync(src, { recursive: true }).filter(name => /\.tsx?$/.test(name)).map(name => fs.readFileSync(path.join(src, name), 'utf8'))

test('every link between pages names a page the app shell can show', () => {
  const shell = fs.readFileSync(path.join(src, 'components/layout/AppShell.tsx'), 'utf8')
  const shown = new Set([...shell.matchAll(/leftTab === '([a-z]+)'/g)].map(match => match[1]))
  const aliases = shell.match(/const goToTab = .*/)[0]
  const linked = new Set(files.flatMap(text => [...text.matchAll(/onNavigate\('([a-z]+)'\)|type: 'open-settings', section: '([a-z]+)'/g)].map(match => match[1] ?? match[2])))
  expect([...linked]).toEqual(expect.arrayContaining(['timeline', 'history', 'changes']))
  const settings = ['general', 'lfs', 'locks', 'cleanup']
  expect([...linked].filter(name => !shown.has(name) && !aliases.includes(`'${name}'`) && !settings.includes(name))).toEqual([])
  expect(shell.match(/as TabId\)/g) ?? []).toHaveLength(1) // Only goToTab may turn a name into a page.
})
