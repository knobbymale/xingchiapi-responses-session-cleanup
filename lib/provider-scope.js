import { AsyncLocalStorage } from 'node:async_hooks'
import { checkpointGeneration } from './quick-compact.js'

// DSH adapters often start fetch inside an async generator's first next(), not
// while constructing it. Scope each operation without leaking into its consumer.
export function providerBoundary() {
  const scope = new AsyncLocalStorage()
  return {
    current: () => scope.getStore()?.id,
    checkpoint: () => checkpointGeneration(scope.getStore()?.messages),
    stream(options, next) {
      const id = !options?.purpose && typeof options?.provider === 'string' ? options.provider : undefined
      const frame = id ? { id, messages: options.messages } : undefined
      const run = (fn) => scope.run(frame, fn)
      const inner = run(next)
      return {
        [Symbol.asyncIterator]() {
          const it = run(() => inner[Symbol.asyncIterator]())
          const wrap = (method) => (...args) => run(() => it[method](...args))
          return { [Symbol.asyncIterator]() { return this }, next: wrap('next'),
            ...(it.return && { return: wrap('return') }), ...(it.throw && { throw: wrap('throw') }) }
        },
      }
    },
  }
}
