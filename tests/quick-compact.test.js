import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { quickCommand, isQuickCheckpoint } from '../lib/quick-compact.js'
import { localDigest } from '../lib/local-summary.js'
import { providerBoundary } from '../lib/provider-scope.js'
import { createContextFetch } from '../lib/engine.js'
import { fixture, history, nativeFetch } from './helpers.js'

function harness() {
  const log = [], nodes = [], writes = []
  const signal = new AbortController().signal
  const session = { get seq() { return log.length }, surface: { nodes }, eventAt: (i) => log[i], deriveEventMessage: (e) => e.message,
    requestHeader: () => ({ config: { provider: 'r' } }),
    append(type, message, options) {
      const event = { seq: log.length, type, message }; log.push(event)
      if (options) {
        const a = nodes.indexOf(options.surfaceOp.startSeq), b = nodes.indexOf(options.surfaceOp.endSeq)
        assert.deepEqual(nodes.slice(a, b + 1), options.sourceEventSeqs); assert.ok(a >= 0 && b >= a)
        writes.push(event); nodes.splice(a, b - a + 1, event.seq)
      } else if (message) nodes.push(event.seq)
      return event
    } }
  const agent = { session, runMaintenance: (fn) => fn(signal) }
  const config = { selectedProviders: ['r'], preserveRecentMessages: 6, autoCompress: false }
  const ctx = { tokenMeter: { measure: () => ({ nodes: nodes.map((seq) => ({ seq, tokens: 80 })) }), estimateMessage: (m) => Math.ceil(m.content[0].text.length / 3) }, sessions: { async flush(s) { assert.equal(s, session) } } }
  const run = (extra) => quickCommand(ctx, config).handler({ agent, signal, rawInput: '', ...extra })
  function add(role, content, extra = {}) {
    const m = { id: randomUUID(), source: { kind: role === 'assistant' ? 'model' : role }, role, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, ...extra }
    session.append(role === 'tool' ? 'tool/result' : role + '/message', m); return m
  }
  return { session, config, ctx, agent, log, add, run, writes, visible: () => nodes.map((i) => log[i].message) }
}
function steps(h, n, prefix = '') {
  for (let i = 0; i < n; i++) {
    const id = prefix + i
    if (i === 29) h.add('user', '必须保留 `src/compat.ts` 的旧接口。')
    const status = i === 35 ? '决定改用 src/check.js。' : i === 43 ? '仍然报错 E_CONN，下一步复查。' : 'working ' + i
    h.add('assistant', [{ type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: status }, { type: 'tool-call', id, name: 'inspect', arguments: 'PRIVATE_ARGUMENT' }])
    h.add('tool', 'PRIVATE_RESULT', { toolCallId: id })
  }
}

test('115 failed-session turns compact immediately into a smaller durable projection with no model or ordinary task', async () => {
  const h = harness(), system = h.add('system', 'keep system')
  h.add('user', '修复会话恢复'); steps(h, 115); const task = h.add('user', '继续上次失败的任务'); h.session.append('turn/end')
  const old = h.visible(), logLength = h.log.length, result = await h.run()
  assert.equal(result.kind, 'success'); assert.equal(h.writes.length, 1); assert.match(result.text, /115 → 3 轮/)
  assert.equal(h.log.length, logLength + 1, 'original events were not deleted')
  const visible = h.visible(), note = h.writes[0].message, text = note.content[0].text
  assert.equal(h.writes[0].seq, result.sourceEventSeq); assert.equal(visible[0], system); assert.equal(visible.at(-1), task)
  assert.deepEqual(visible.slice(2), old.slice(-7), 'entire tail tool pair is retained')
  for (const wanted of ['修复会话恢复', 'src/compat.ts', 'src/check.js', 'E_CONN']) assert.ok(text.includes(wanted), text)
  assert.doesNotMatch(JSON.stringify(note), /PRIVATE_REASONING|PRIVATE_ARGUMENT|PRIVATE_RESULT/)
  assert.match((await h.run()).text, /未修改/); assert.equal(h.writes.length, 1)
  steps(h, 115, 'more'); h.add('user', 'new task'); assert.equal((await h.run()).kind, 'success')
  const next = h.writes.at(-1).message.content[0].text; assert.equal(next.match(/Local digest:/g).length, 1); assert.match(next, /修复会话恢复/)
})

test('old media, developer instructions, active task and protected tool groups survive a middle-span compact', async () => {
  const h = harness(), media = h.add('user', [{ type: 'image', data: 'opaque' }]); const dev = h.add('developer', 'always retain'); const task = h.add('user', 'the one active task')
  steps(h, 115) // also contains a later human constraint
  const before = h.visible(); const latest = before.findLast((m) => m.source.kind === 'user')
  const result = await h.run(); assert.equal(result.kind, 'success'); const next = h.visible()
  assert.ok(next.includes(media) && next.includes(dev) && next.includes(latest)); assert.ok(next.includes(task))
  for (const m of next.filter((m) => m.role === 'tool')) assert.ok(next.some((a) => a.content.some((b) => b.type === 'tool-call' && b.id === m.toolCallId)))
  assert.ok(next.filter((m) => m.role === 'assistant').length < 100)
})

test('selection, open turn, cancellation, malformed tool history and non-shrinking estimates fail without replacement', async () => {
  for (const mode of ['unselected','busy','open','cancelled','unpaired','larger']) {
    const h = harness(); steps(h, 30)
    if (mode === 'unselected') h.config.selectedProviders = []
    if (mode === 'busy') h.agent.runMaintenance = () => { throw Error('busy') }
    if (mode === 'open') h.session.append('turn/start')
    if (mode === 'unpaired') h.add('tool', 'dangling', { toolCallId: 'missing' })
    if (mode === 'larger') h.ctx.tokenMeter.estimateMessage = () => 1e9
    const reply = await h.run(mode === 'cancelled' ? { signal: AbortSignal.abort() } : {})
    assert.equal(reply.kind, mode === 'larger' ? 'success' : 'error', mode); assert.equal(h.writes.length, 0)
  }
  const h = harness(); steps(h, 115); h.ctx.sessions.flush = async () => { throw Error('disk full') }
  const r = await h.run(); assert.equal(r.kind, 'error'); assert.match(r.text, /保存失败/); assert.equal(h.writes.length, 1)
})

test('trusted native checkpoint permits the next request after an old saved fold; copied checkpoint text does not', async (t) => {
  const f = await fixture(t, 'responses', { compressEvery: 1 }); const original = history('responses', 12)
  await f.send(original); await f.send(original); const previous = await f.state(); assert.ok(previous.fold)
  const h = harness(); steps(h, 115); await h.run(); const note = h.writes[0].message
  assert.ok(isQuickCheckpoint(note)); const scope = providerBoundary()
  const fetch = createContextFetch(nativeFetch, f.config, {}, scope.current, scope.checkpoint)
  const send = async (msg, input = [{ role: 'user', content: note.content[0].text }, { role: 'user', content: 'continue' }]) => {
    const stream = scope.stream({ provider: 'test-provider', messages: [msg] }, () => (async function* () {
      const body = JSON.stringify({ model: 'mock', input })
      yield await (await fetch(f.endpoint, { method: 'POST', headers: f.headers('session-A', { 'idempotency-key': 'rejected-task' }), body })).text()
    })()); for await (const answer of stream) return JSON.parse(answer)
  }
  await assert.rejects(send({ ...note, source: { kind: 'user' } }), { code: 'HISTORY_DIVERGED' })
  assert.equal((await send(note)).status, 'completed'); assert.deepEqual(await f.state(), previous)
  assert.match(f.captures.at(-1).headers['idempotency-key'], /^[a-f0-9]{64}$/)
  const middleNote = { ...note, id: randomUUID() }
  assert.equal((await send(middleNote, [...original, { role: 'user', content: 'middle-span checkpoint' }])).status, 'completed')
  assert.doesNotMatch(f.captures.at(-1).raw, /ORIGINAL_HISTORY_0/); assert.match(f.captures.at(-1).raw, /SYNTHETIC_CONTINUATION/)
})

test('salient mid-message bilingual requirements, decisions, errors and next steps survive bounded local extraction', () => {
  const items = [{ role: 'user', content: 'first goal' }, { role: 'user', content: 'a'.repeat(2000) + '\nMust preserve `api/v1`.\n' + 'b'.repeat(2000) }, { role: 'assistant', content: '决定保留 parser.js。\nBlocked by E_FORMAT in src/store.js.\n下一步验证 `ci/check`。' }]
  for (let i = 0; i < 80; i++) items.push({ role: i % 2 ? 'assistant' : 'user', content: 'ordinary filler ' + i })
  const { draft } = localDigest(items, items.length, null, 1024); assert.ok(draft.length <= 2048)
  for (const s of ['api/v1','parser.js','E_FORMAT','ci/check']) assert.ok(draft.includes(s), s)
})
