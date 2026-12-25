const { test, expect } = require('@playwright/test')
const { component } = require('../renderer-harness')

function setup({ focused = true, pauseFails = false } = {}) {
  let now = 100
  const ipcCalls = []
  const timers = new Map()
  const { useOperationStore: store } = component('src/stores/operationStore.ts', {
    zustand: require('zustand'),
    '@/ipc': { ipc: {
      forecastPause: async () => {
        ipcCalls.push('pause')
        if (pauseFails) throw Error('forecast unavailable')
      },
      forecastResume: async () => { ipcCalls.push('resume') },
      notifyDesktop: async notice => { ipcCalls.push(notice) },
    } },
  }, {
    Date: { now: () => now },
    Error,
    document: { hasFocus: () => focused },
    setTimeout: (fn, delay) => {
      const id = Symbol()
      timers.set(id, { fn, delay })
      return id
    },
    clearTimeout: id => timers.delete(id),
  }).exports
  return { store, state: store.getState, ipcCalls, timers, advance: ms => { now += ms } }
}

test('operation progress never moves backwards across overlapping Git and LFS phases', () => {
  const { state } = setup()
  state().start('Push')
  state().updateStep({ id: 'lfs-up', progress: 100, status: 'done' })
  state().updateStep({ id: 'write', progress: 40, status: 'running' })
  expect(state().latestStep).toMatchObject({ id: 'write', overallProgress: 93 })
  state().updateStep({ id: 'write', progress: 100, status: 'done' })
  expect(state().steps.map(step => step.id)).toEqual(['lfs-up', 'write'])
  state().updateStep({ id: 'unlock-batch', progress: 150, status: 'done' })
  expect(state().maxProgress).toBe(100)
  state().start('Pull')
  expect(state()).toMatchObject({ maxProgress: 0, steps: [], latestStep: null })
})

test('starting a foreground operation cancels auto-finish from a prior lock action', () => {
  const { state, timers } = setup()
  state().updateStep({ id: 'lock', label: 'Lock file', status: 'done' })
  expect(state()).toMatchObject({ isRunning: true, autoStarted: true })
  expect([...timers.values()].map(timer => timer.delay)).toEqual([650])

  state().start('Push')
  expect(timers.size).toBe(0)
  expect(state()).toMatchObject({ label: 'Push', isRunning: true, autoStarted: false, steps: [] })
})

test('an implicit operation surfaces terminal failure and expires its feedback', () => {
  const { state, timers } = setup()
  state().updateStep({ id: 'unlock', label: 'Unlock', status: 'error', detail: 'Access denied' })
  const [autoFinish] = timers.values()
  autoFinish.fn()
  expect(state()).toMatchObject({ isRunning: false, feedback: { kind: 'error', details: 'Access denied' } })
  const [feedback] = timers.values()
  expect(feedback.delay).toBe(10000)
  feedback.fn()
  expect(state().feedback).toBeNull()
})

test('foreground work completes and resumes polling even if pausing it fails', async () => {
  const { state, ipcCalls, advance } = setup({ pauseFails: true })
  const result = await state().run('Fetch…', async () => {
    expect(state()).toMatchObject({ isRunning: true, label: 'Fetch…' })
    advance(6000)
    return 'fetched'
  })
  expect(result).toBe('fetched')
  expect(ipcCalls).toEqual(['pause', 'resume'])
  expect(state()).toMatchObject({ isRunning: false, feedback: { kind: 'success', text: 'Fetch complete' } })
})

test('foreground failure preserves the error, resumes polling and notifies an unfocused window', async () => {
  const { state, ipcCalls, advance } = setup({ focused: false })
  const error = Error('Remote rejected the push')
  await expect(state().run('Push', async () => {
    advance(5000)
    throw error
  })).rejects.toBe(error)
  expect(ipcCalls).toEqual(['pause', {
    event: 'operationComplete', title: 'Push failed', body: error.message, urgent: true,
  }, 'resume'])
  expect(state()).toMatchObject({ isRunning: false, feedback: { kind: 'error', details: error.message } })
})

// Batch steps are published together after a short wait.
function runPublish(timers) {
  const [[id, timer]] = [...timers].filter(([, { delay }]) => delay <= 100)
  timers.delete(id)
  timer.fn()
}

test('a large batch publishes a few times a second and loses no file result', () => {
  const { store, state, timers, advance } = setup()
  let publishes = 0
  store.subscribe(() => { publishes++ })
  state().start('Unlocking 3000 files')
  for (let i = 0; i < 3000; i++) {
    for (const status of ['running', i % 20 ? 'done' : 'error']) {
      state().updateStep({ id: `unlock-batch-file-${i}`, label: 'Unlocking file', status, detail: `f${i}` })
      advance(1)
      if ([...timers.values()].some(timer => timer.delay <= 100) && i % 50 === 49) runPublish(timers)
    }
    state().updateStep({ id: 'unlock-batch', label: 'Unlocking files', status: 'running', progress: 5 + i / 34, current: i + 1, total: 3000 })
  }
  expect(publishes).toBeLessThan(130)
  state().updateStep({ id: 'unlock-batch', label: 'Files unlocked', status: 'done', progress: 100, current: 3000, total: 3000 })
  const files = state().steps.filter(step => step.id.startsWith('unlock-batch-file-'))
  expect(files).toHaveLength(3000)
  expect(files.filter(step => step.status === 'error')).toHaveLength(150)
  expect(files.some(step => step.status === 'running')).toBe(false)
  expect(state().latestStep).toMatchObject({ id: 'unlock-batch', status: 'done', overallProgress: 100 })
  expect([...timers.values()].every(timer => timer.delay > 100)).toBe(true)
})

test('steps waiting to be published survive finish and never leak into the next operation', () => {
  const { state, timers } = setup()
  state().start('Unlocking files')
  state().updateStep({ id: 'unlock-batch-file-0', label: 'Unlocking file', status: 'running' })
  state().updateStep({ id: 'unlock-batch-file-0', label: 'File unlocked', status: 'done' })
  state().finish()
  expect(state()).toMatchObject({ isRunning: false, latestStep: null })
  expect(state().steps).toMatchObject([{ id: 'unlock-batch-file-0', status: 'done' }])
  state().start('Unlocking files')
  state().updateStep({ id: 'unlock-batch-file-0', label: 'Unlocking file', status: 'running' })
  state().updateStep({ id: 'unlock-batch-file-1', label: 'Unlocking file', status: 'running' })
  state().start('Push')
  expect(state().steps).toEqual([])
  expect(timers.size).toBe(0)
})

test('per-file batch steps keep the batch count and do not end an implicit batch early', () => {
  const { state, timers } = setup()
  state().start('Push')
  state().updateStep({ id: 'write', progress: 100, status: 'done' })
  state().finish()
  timers.clear()
  // The Dashboard starts a batch without run(); the last operation's peak must not carry over.
  state().updateStep({ id: 'unlock-batch', label: 'Unlocking files', status: 'running', progress: 26, current: 1, total: 4 })
  expect(state().latestStep.overallProgress).toBeLessThan(100)
  state().start('Unlocking 4 files')
  state().updateStep({ id: 'unlock-batch', label: 'Unlocking files', status: 'running', progress: 26, current: 1, total: 4 })
  state().updateStep({ id: 'unlock-batch-file-1', label: 'Unlocking file', status: 'running', detail: 'b.uasset' })
  runPublish(timers)
  expect(state().latestStep).toMatchObject({ id: 'unlock-batch', current: 1, total: 4, progress: 26, overallProgress: 26, detail: 'b.uasset' })
  expect(state().steps.map(step => step.id)).toContain('unlock-batch-file-1')

  state().reset()
  timers.clear()
  state().updateStep({ id: 'unlock-batch', label: 'Unlocking files', status: 'running', progress: 26, current: 1, total: 4 })
  state().updateStep({ id: 'unlock-batch-file-1', label: 'File unlocked', status: 'done' })
  runPublish(timers)
  expect(timers.size).toBe(0)
  state().updateStep({ id: 'unlock-batch', label: 'Files unlocked', status: 'done', progress: 100, current: 4, total: 4 })
  expect(timers.size).toBe(1)
})
