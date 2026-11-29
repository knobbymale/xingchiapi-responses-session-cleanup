import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { apply } from '../index.js'

const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
test('composer slot uses only the current session command, independent of the settings and plugin manager', async () => {
  let plugin, buttonSlot, render, calls = [], result, release
  const ctx = { inject(keys, fn) { if (keys.includes('remote.commands')) fn(this) }, slots: {
    inject(name, fn) { assert.equal(name, 'conversation.input.right'); fn() }, register(slot, component) { buttonSlot = slot; render = component },
  }, remote: { commands: { async execute(id, line, attachments) { calls.push([id, line, [...attachments]]); if (result) return result; return new Promise((r) => { release = r }) } } } }
  const h = (type, props, ...children) => typeof type === 'function' ? type(props) : { type, props, children }
  const react = { createElement: h, useRef: (current) => ({ current }), useEffect: (start) => start(), useState: () => [null, () => {}] }
  runInNewContext(client, { document: { documentElement: { lang: 'zh' } }, window: { __ModuleLoader__: { load(m) { plugin = m } } } })
  plugin.factory(() => react).apply(ctx)
  const props = buttonSlot.inject(), cell = (id, allowed, running) => render({ ...props, sessionId: id, useAccess: (key) => allowed && key === 'commands/execute', useSession: (fn) => fn({ running }) }).children[0]
  for (const b of [cell('A', false, false), cell('B', true, true)]) { assert.equal(b.props.disabled, true); await b.props.onClick() }
  assert.deepEqual(calls, [])
  const b = cell('B', true, false); assert.equal(b.children[0], '快捷压缩'); const click = b.props.onClick(); await b.props.onClick()
  assert.deepEqual(calls, [['B','/quick-compact',[]]]); release({ ok: true, value: { result: { kind: 'success', text: 'done' } } }); await click
  result = { ok: false, error: { message: 'access revoked' } }; await assert.rejects(props.compact('A'), /access revoked/)
  result = { ok: true }; await assert.rejects(props.compact('A'), /未提供/)
})

test('Host registers a distinct maintenance command and removes it on disposal without replacing native compact', () => {
  const commands = new Map([['compact', 'native']]), stops = []
  const ctx = { inject(keys, setup) { assert.deepEqual(keys, ['commands', 'sessions', 'tokenMeter']); setup(this) }, effect(setup) { stops.push(setup()) }, on() { return () => {} },
    commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } } }
  apply(ctx, { selectedProviders: [] }); assert.equal(typeof commands.get('quick-compact')?.handler, 'function'); assert.equal(commands.get('compact'), 'native')
  for (const stop of stops.reverse()) stop(); assert.deepEqual([...commands], [['compact', 'native']])
})
