import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { apply, Config } from '../index.js'
import { providerBoundary } from '../lib/provider-scope.js'
import { identifySession } from '../lib/wire.js'
import { resolveSettings } from '../lib/config.js'
import { fixture, history } from './helpers.js'

// Exercise the public Cordis waterfall shape; adapter fetch starts lazily on next().
function host(t, config) {
  const listeners = new Map()
  const ctx = {
    on(name, cb) { listeners.set(name, cb); return () => listeners.delete(name) },
    effect(start) { const stop = start(); t.after(stop) },
  }
  const selected = Config({}).selectedProviders
  assert.deepEqual(selected.get(), [])
  let ids = []
  apply(ctx, { ...config, selectedProviders: { get: () => ids } })
  return {
    select(...next) { ids = next; listeners.get('loader/volatile-update')() },
    async call(provider, fn, purpose) {
      const next = () => (async function* () { await Promise.resolve(); yield await fn() })()
      const iterable = listeners.has('llm/stream') ? listeners.get('llm/stream')({ provider, purpose }, next) : next()
      for await (const value of iterable) return value
    },
  }
}
for (const api of ['responses', 'chat-completions']) {
  test(`${api}: provider checkbox gates real HTTP on a shared URL/model/session, including live deselection`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 2 })
    const baseline = globalThis.fetch
    const h = host(t, { ...f.config, channels: [{ ...f.config.channels[0], clearSessionIdentifiers: true }] })
    const body = { model: 'same-model', prompt_cache_key: 'keep-when-unselected', [api === 'responses' ? 'input' : 'messages']: history(api) }
    const raw = JSON.stringify(body, null, 2)
    const send = async (headers = f.headers()) => (await globalThis.fetch(f.endpoint, { method: 'POST', headers, body: raw })).text()
    assert.equal(globalThis.fetch, baseline, 'empty selection installs no fetch wrapper')
    await h.call('a', () => send({ 'x-client-request-id': 'not-a-session' }))
    assert.equal(f.captures.at(-1).raw, raw)
    h.select('a')
    await Promise.all([h.call('a', send), h.call('b', send)])
    assert.equal(f.captures.filter((e) => e.raw === raw).length, 2, 'bypassed stream preserves original bytes')
    await h.call('b', send)
    await send({ 'x-provider': 'a', 'x-client-request-id': 'no-session' }) // outside the waterfall
    await h.call('a', send, 'compaction')
    for (const entry of f.captures.slice(-3)) assert.equal(entry.raw, raw)
    await h.call('a', send)
    assert.deepEqual(f.captures.slice(-2).map((e) => e.isSummary), [true, false])
    assert.ok(!f.captures.at(-1).raw.includes('ORIGINAL_HISTORY_0'))
    assert.equal(f.captures.at(-1).headers['x-acp-session'], undefined)
    h.select('a', 'b')
    await h.call('b', send)
    assert.ok(f.captures.at(-1).raw.includes('ORIGINAL_HISTORY_0'), 'newly selected b must not inherit a fold')
    assert.equal(f.captures.filter((e) => e.isSummary).length, 1)
    const counts = async () => Promise.all((await readdir(f.stateDirectory)).sort().map(async (file) => JSON.parse(await readFile(join(f.stateDirectory, file), 'utf8')).totalCompleted))
    const saved = await counts()
    assert.deepEqual([...saved].sort(), [1, 2])
    h.select('b')
    await h.call('a', send)
    assert.equal(f.captures.at(-1).raw, raw, 'unselected a must not replay even an existing fold')
    assert.deepEqual(await counts(), saved)
    h.select()
    assert.equal(globalThis.fetch, baseline)
    await h.call('b', send)
    assert.equal(f.captures.at(-1).raw, raw)
    assert.deepEqual(await counts(), saved)
    assert.equal(f.captures.filter((e) => e.isSummary).length, 1)
  })
}

test('DSH provider context survives lazy next/return and nested unrouted streams cannot inherit it', async () => {
  const scope = providerBoundary(), seen = []
  const record = () => seen.push(scope.current())
  const nested = () => scope.stream({}, () => (async function* () { await Promise.resolve(); record(); yield 1 })())
  const s = scope.stream({ provider: 'outer' }, () => {
    record()
    return (async function* () {
      try { for await (const v of nested()) { record(); yield v } }
      finally { await Promise.resolve(); record() }
    })()
  })
  const it = s[Symbol.asyncIterator]()
  await it.next(); record(); await it.return(); record()
  assert.deepEqual(seen, ['outer', undefined, 'outer', undefined, 'outer', undefined])
})

test('unscoped old state blocks selected traffic but never disables passthrough', async (t) => {
  const f = await fixture(t), h = host(t, f.config)
  const old = identifySession(resolveSettings(f.config).channels[0], new Headers(f.headers()), {})
  await writeFile(join(f.stateDirectory, old + '.json'), JSON.stringify({ version: 1, completedSteps: 95, totalCompleted: 95, compressions: 0, fold: null }))
  const send = () => globalThis.fetch(f.endpoint, { method: 'POST', headers: f.headers(), body: JSON.stringify({ input: history('responses') }) })
  h.select('a')
  await assert.rejects(h.call('a', send), { code: 'UNSCOPED_STATE' })
  assert.equal(f.captures.length, 0)
  await (await h.call('b', send)).text()
  assert.equal(f.captures.length, 1)
  assert.deepEqual(await readdir(f.stateDirectory), [old + '.json'])
})

test('settings page lists live display names, saves exact route IDs and clears by revision', async () => {
  let module, slot
  const ctx = { inject(_, install) { install(this) }, slots: { inject: (_, install) => install(), register: (options, component) => { if (options.name === 'plugins.bundle.config') slot = { options, component } } } }
  const ok = (value) => ({ ok: true, value })
  let selected = [], revision = 3
  ctx.remote = {
    llm: { listProviders: () => ok([{ id: 'A', name: '同名' }, { id: 'a', name: '同名' }]) },
    settings: {
      describe: () => ok({ writable: true, namespaces: [{ ns: 'xingchiapi-responses-cleanup', value: { selectedProviders: selected }, revision }] }),
      update(ns, patch, expected) {
        assert.equal(ns, 'xingchiapi-responses-cleanup'); assert.deepEqual(Object.keys(patch), ['selectedProviders'])
        if (expected !== revision) return { ok: false, error: { message: 'revision conflict' } }
        selected = [...patch.selectedProviders]; revision++; return ok({ value: { selectedProviders: selected }, revision })
      },
    },
  }
  runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), { window: { __ModuleLoader__: { load(m) { module = m } } } })
  module.factory(() => ({})).apply(ctx)
  assert.equal(slot.options.name, 'plugins.bundle.config'); assert.equal(slot.options.key, module.id)
  const { api } = slot.options.inject()
  const initial = await api.load()
  assert.equal(JSON.stringify(initial.rows), JSON.stringify([['A', '同名'], ['a', '同名']]))
  await api.save(['A'], initial.revision)
  await assert.rejects(api.save(['a'], initial.revision), /revision conflict/)
  const current = await api.load(); assert.deepEqual(current.selected, ['A'])
  await api.save([], current.revision); assert.deepEqual((await api.load()).selected, [])
})
