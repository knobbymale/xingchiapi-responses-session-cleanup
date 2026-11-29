import { access, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { contextError } from './wire.js'

const queues = new Map()
const initialState = () => ({ version: 1, completedSteps: 0, totalCompleted: 0, compressions: 0, fold: null })
function validLocalSpan(fold) {
  const local = fold.local
  if (local === undefined) return true // pre-local folds are semantic checkpoints
  return local && Number.isSafeInteger(local.from) && local.from >= 0 && local.from < fold.covered.length
    && (local.from === 0 ? local.checkpoint === undefined : typeof local.checkpoint === 'string' && local.checkpoint.trim() && local.checkpoint.length <= 2048)
}
function validate(state) {
  // A fold of imported/limited history need not have any local successes yet.
  // Old files have only cadence folds; keep their original counter checks.
  const zeroStep = state?.zeroStepCompressions === undefined ? 0 : state.zeroStepCompressions
  if (!state || state.version !== 1 || !['completedSteps', 'totalCompleted', 'compressions'].every((key) => Number.isSafeInteger(state[key]) && state[key] >= 0)
    || !Number.isSafeInteger(zeroStep) || zeroStep < 0 || zeroStep > state.compressions
    || state.compressions - zeroStep > state.totalCompleted - state.completedSteps
    || (state.compressions === zeroStep && state.totalCompleted !== state.completedSteps)
    || (state.compressions === 0) !== (state.fold === null)
    || (state.fold !== null && (!state.fold || typeof state.fold.summary !== 'string' || !state.fold.summary.trim() || !Array.isArray(state.fold.covered) || !state.fold.covered.length || !validLocalSpan(state.fold) || state.fold.covered.some((hash) => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))))) {
    throw contextError('STATE_CORRUPT', 'Saved state is invalid. Restore it from backup or use a new session ID; the request was not sent.')
  }
  return state
}

export class FileStateStore {
  constructor(directory) { this.directory = resolve(directory) }
  path(key) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid state key')
    return join(this.directory, `${key}.json`)
  }
  async rejectLegacyState(key) {
    // Pre-selector state has no provider owner. Never silently resend its raw
    // prefix or adopt counts/folds belonging to another route at this endpoint.
    for (const path of [this.path(key), this.path(key) + '.lock']) {
      try { await access(path) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
      throw contextError('UNSCOPED_STATE', 'Existing session state predates provider selection. Confirm its owner and migrate offline or explicitly start a new session; request was not sent.')
    }
  }
  async acquire(key, signal) {
    const path = this.path(key)
    const previous = queues.get(path) ?? Promise.resolve()
    let releaseQueue
    const current = new Promise((resolveQueue) => { releaseQueue = resolveQueue })
    const waiting = previous.then(() => current)
    queues.set(path, waiting)
    let handle
    let lockOwned = false
    try {
      await new Promise((resolveWait, rejectWait) => {
        const abort = () => { signal?.removeEventListener('abort', abort); rejectWait(signal.reason) }
        if (signal?.aborted) return abort()
        signal?.addEventListener('abort', abort, { once: true })
        previous.then(() => { signal?.removeEventListener('abort', abort); resolveWait() }, rejectWait)
      })
      signal?.throwIfAborted()
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      try {
        handle = await open(`${path}.lock`, 'wx', 0o600)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        // Never race another process by unlinking a lock based on a stale PID probe.
        throw contextError('STATE_BUSY', 'Session lock exists. Retry after the other request finishes. After a crash, verify no process uses this session before manually removing its .lock file.')
      }
      lockOwned = true
      await handle.writeFile(JSON.stringify({ pid: process.pid }))
      let released = false
      return async ({ preserve = false } = {}) => {
        if (released) return
        released = true
        try { await handle.close() } finally {
          try { if (!preserve) await unlink(`${path}.lock`) } finally {
            releaseQueue()
            if (queues.get(path) === waiting) queues.delete(path)
          }
        }
      }
    } catch (error) {
      try { await handle?.close() } finally {
        if (lockOwned) await unlink(`${path}.lock`).catch(() => {})
        releaseQueue()
        void waiting.then(() => { if (queues.get(path) === waiting) queues.delete(path) })
      }
      throw error
    }
  }
  async load(key) {
    try { return validate(JSON.parse(await readFile(this.path(key), 'utf8'))) }
    catch (error) {
      if (error.code === 'ENOENT') return initialState()
      if (error.code === 'STATE_CORRUPT') throw error
      throw contextError('STATE_UNREADABLE', 'Cannot read saved session state. The request was not sent.')
    }
  }
  async save(key, state) {
    validate(state)
    const path = this.path(key)
    const temp = `${path}.${randomUUID()}.tmp`
    let handle
    try {
      handle = await open(temp, 'wx', 0o600)
      await handle.writeFile(JSON.stringify(state))
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(temp, path)
    } finally {
      await handle?.close()
      await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error })
    }
  }
}
