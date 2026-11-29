import { AsyncLocalStorage } from 'node:async_hooks'

// DSH adapters often start fetch inside an async generator's first next(), not
// while constructing it. Scope each operation without leaking into its consumer.
export function providerBoundary() {
  const scope = new AsyncLocalStorage()
  return {
    current: () => scope.getStore(),
    stream(options, next) {
      const id = !options?.purpose && typeof options?.provider === 'string' ? options.provider : undefined
      const run = (fn) => scope.run(id, fn)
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
