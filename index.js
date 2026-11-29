import { createContextFetch } from './lib/engine.js'
import { selectedProviders } from './lib/config.js'
import { providerBoundary } from './lib/provider-scope.js'
import { quickCommand } from './lib/quick-compact.js'
export { Config } from './lib/config.js'
export { createContextFetch } from './lib/engine.js'

export const name = 'generic-responses-context'
const INSTALLED = Symbol.for('@local/xingchiapi-responses-cleanup/fetch')

function install(ctx, config) {
  if (globalThis[INSTALLED]) throw new Error('Generic context compression is already installed in this process. Enable one copy only.')
  const previous = globalThis.fetch
  const scope = providerBoundary()
  const compress = createContextFetch(previous?.bind(globalThis), config, ctx.logger, scope.current, scope.checkpoint)
  const off = ctx.on('llm/stream', scope.stream, { global: true })
  let active = true
  const wrapped = (input, init) => active ? compress(input, init) : previous.call(globalThis, input, init)
  globalThis[INSTALLED] = globalThis.fetch = wrapped
  ctx.logger?.info?.('指定提供商上下文压缩已启用；powered by billion-context / acp-kernel (https://github.com/ranxianglei/billion-context)')
  return () => {
    active = false
    if (globalThis.fetch === wrapped) globalThis.fetch = previous
    if (globalThis[INSTALLED] === wrapped) delete globalThis[INSTALLED]
    off()
  }
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  // Optional host capabilities: the wire adapter also runs without a composer.
  ctx.inject?.(['commands', 'sessions', 'tokenMeter'], (child) => {
    child.effect(() => child.commands.register(quickCommand(child, config)))
  })
  ctx.effect(() => {
    let uninstall
    function sync() {
      if (selectedProviders(config).length) uninstall ??= install(ctx, config)
      else if (uninstall) { uninstall(); uninstall = undefined }
    }
    sync()
    const off = ctx.on('loader/volatile-update', sync)
    return () => { off(); uninstall?.() }
  })
}
