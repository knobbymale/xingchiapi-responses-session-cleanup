import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FileStateStore } from '../lib/state.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../.session-state')
const keyA = 'a'.repeat(64)
const keyB = 'b'.repeat(64)

async function fixture(t) {
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'state-test-'))
  t.after(async () => {
    assert.equal(dirname(directory), root, 'only remove this test-created session directory')
    await rm(directory, { recursive: true, force: true })
  })
  return new FileStateStore(directory)
}

test('aborting the last queued waiter preserves the active session queue', async (t) => {
  const store = await fixture(t)
  const releaseA = await store.acquire(keyA)
  let releaseB
  let cOutcome
  try {
    const abortB = new AbortController()
    const waitingB = store.acquire(keyA, abortB.signal).then((release) => { releaseB = release; return release })
    abortB.abort()
    await assert.rejects(waitingB, { name: 'AbortError' })

    const abortC = new AbortController()
    cOutcome = store.acquire(keyA, abortC.signal).then(
      (release) => ({ release }),
      (error) => ({ error }),
    )
    // Drain promise continuations. A genuine queued wait retains its abort
    // listener; a broken queue removes it before trying the existing lock file.
    await new Promise((resolveTurn) => setImmediate(resolveTurn))
    assert.equal(getEventListeners(abortC.signal, 'abort').length, 1, 'C must remain queued while A owns the lock')

    await releaseA()
    const outcome = await cOutcome
    assert.equal(outcome.error, undefined, 'C must acquire after A releases, rather than fail STATE_BUSY')
    await outcome.release()
    assert.equal(getEventListeners(abortC.signal, 'abort').length, 0, 'acquisition must remove the waiting abort listener')
  } finally {
    await releaseA()
    await releaseB?.()
    if (cOutcome) await (await cOutcome).release?.()
  }
})

test('distinct session locks and persisted request counts remain independent', { timeout: 5000 }, async (t) => {
  const store = await fixture(t)
  const releaseA = await store.acquire(keyA)
  let releaseB
  try {
    releaseB = await store.acquire(keyB)
    const stateA = { version: 1, completedSteps: 7, totalCompleted: 7, compressions: 0, fold: null }
    const stateB = { version: 1, completedSteps: 11, totalCompleted: 11, compressions: 0, fold: null }
    await store.save(keyA, stateA)
    await store.save(keyB, stateB)
    assert.deepEqual(await store.load(keyA), stateA)
    assert.deepEqual(await store.load(keyB), stateB)
  } finally {
    await releaseB?.()
    await releaseA()
  }
})
