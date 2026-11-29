import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, history, pair } from './helpers.js'
import { DEFAULT_CHANNELS, resolveSettings } from '../lib/config.js'

const limitCode = 'session_turn_limit_exceeded'
const rejection = { status: 400, text: JSON.stringify({ error: { type: 'invalid_request_error', code: limitCode } }) }
const calls = (f) => f.captures.map((entry) => entry.isSummary ? 'summary' : 'ordinary')

test('the built-in 100-turn guard follows the exact endpoint, including existing channel rows', () => {
  const channel = (row) => resolveSettings({ channels: [row] }).channels[0]
  assert.equal(resolveSettings({}).channels[0].historyTurnLimit, 100)
  assert.equal(channel({ ...DEFAULT_CHANNELS[0], id: 'alias' }).historyTurnLimit, 100)
  assert.equal(channel({ ...DEFAULT_CHANNELS[0], baseURL: 'https://api.xingchiapi.com.example/v1' }).historyTurnLimit, 0)
  assert.equal(channel({ ...DEFAULT_CHANNELS[0], historyTurnLimit: 0 }).historyTurnLimit, 0)
  assert.throws(() => channel({ ...DEFAULT_CHANNELS[0], historyTurnLimit: -1 }))
})

test('a cold 100-model-step Responses history folds before dispatch; 99 steps and saved coverage do not trigger it', async (t) => {
  const f = await fixture(t)
  f.reload({ channels: [{ ...f.config.channels[0], historyTurnLimit: 100 }] })
  const items = [{ role: 'user', content: 'initial task' }]
  for (let i = 0; i < 99; i++) {
    // A reasoning item, assistant text and parallel calls form ONE model step.
    const [callA, resultA] = pair('responses', `a-${i}`), [callB, resultB] = pair('responses', `b-${i}`)
    items.push({ type: 'reasoning', summary: [] }, { role: 'assistant', content: `plan ${i}` }, callA, callB, resultA, resultB)
  }
  await f.send(items, { session: 'below' })
  assert.deepEqual(calls(f), ['ordinary'])
  items.push(...pair('responses', 'tool-only'), { role: 'user', content: 'continue the current task' })
  await f.send(items)
  assert.deepEqual(calls(f), ['ordinary', 'summary', 'ordinary'])
  const sent = f.captures.at(-1).body.input
  assert.match(JSON.stringify(sent[0]), /SYNTHETIC_CONTINUATION/)
  assert.deepEqual(sent.slice(1), items.slice(-9), 'keep the entire last parallel tool burst, tool-only step and current task')
  assert.equal((await f.state()).totalCompleted, 1)
  f.reload()
  await f.send(items)
  assert.deepEqual(calls(f), ['ordinary', 'summary', 'ordinary', 'ordinary'])
  assert.deepEqual(f.captures.at(-1).body.input, sent)
})

test('explicit HTTP 400 triggers one folded SSE retry within the same request, even at zero local successes', async (t) => {
  const f = await fixture(t)
  f.setOrdinaryMode(({ raw }) => raw.includes('ORIGINAL_HISTORY_0') ? rejection : 'sse-success')
  const input = [...history('responses'), { role: 'user', content: 'next task' }]
  const body = { input, instructions: 'keep these instructions', model: 'test-model', stream: true }
  const send = () => f.fetch(new Request(f.endpoint, { method: 'POST', headers: f.headers('session-A', { 'idempotency-key': 'task-key' }), body: JSON.stringify(body) }))
  const result = await send()
  assert.equal(result.status, 200)
  assert.match(await result.text(), /response.completed/)
  assert.deepEqual(calls(f), ['ordinary', 'summary', 'ordinary'])
  const [original, summary, retry] = f.captures
  assert.equal(original.headers['idempotency-key'], 'task-key')
  assert.equal(summary.headers['idempotency-key'], undefined)
  assert.ok(retry.headers['idempotency-key'] && retry.headers['idempotency-key'] !== 'task-key')
  assert.equal(retry.headers.authorization, original.headers.authorization)
  assert.deepEqual(retry.body, { ...body, input: [input[0], retry.body.input[1], ...input.slice(-6)] })
  assert.match(JSON.stringify(retry.body.input[1]), /SYNTHETIC_CONTINUATION/)
  const saved = await f.state()
  assert.deepEqual([saved.completedSteps, saved.totalCompleted, saved.compressions], [1, 1, 1])
  f.reload()
  await (await send()).text()
  assert.deepEqual(calls(f), ['ordinary', 'summary', 'ordinary', 'ordinary'])
  assert.equal(f.captures.at(-1).headers['idempotency-key'], retry.headers['idempotency-key'])
})

test('a second rejection is returned intact, with zero fake successes and no recursive retry', async (t) => {
  const f = await fixture(t)
  const topLevel = { status: 400, text: JSON.stringify({ code: limitCode, message: 'reached 100 model turns' }) }
  f.setOrdinaryMode(topLevel)
  const items = history('responses')
  const { response, text } = await f.send(items)
  assert.equal(response.status, 400)
  assert.equal(text, topLevel.text)
  assert.deepEqual(calls(f), ['ordinary', 'summary', 'ordinary'])
  const saved = await f.state()
  assert.ok(saved.fold)
  assert.deepEqual([saved.completedSteps, saved.totalCompleted, saved.compressions], [0, 0, 1])
  f.reload()
  const again = await f.send(items)
  assert.equal(again.text, topLevel.text, 'no new foldable prefix; preserve provider error')
  assert.deepEqual(calls(f), ['ordinary', 'summary', 'ordinary', 'ordinary'])
  assert.deepEqual(await f.state(), saved)
})

test('recovery extends an existing fold without resending its originals or losing it on summary failure', async (t) => {
  const f = await fixture(t, 'responses', { compressEvery: 1, preserveRecentMessages: 2 })
  await f.send(history('responses'))
  await f.send(history('responses'), { mode: 'http-error' }) // saved fold, no successful step since
  const previous = await f.state()
  assert.deepEqual([previous.completedSteps, previous.totalCompleted, previous.compressions], [0, 1, 1])
  f.reload({ compressEvery: 95 })
  f.setOrdinaryMode(({ raw }) => raw.includes('ORIGINAL_HISTORY_7') ? rejection : 'success')
  f.setSummaryMode('http-error')
  await assert.rejects(f.send(history('responses', 16)), { code: 'SUMMARY_HTTP_ERROR' })
  assert.deepEqual(await f.state(), previous)
  f.setSummaryMode('success')
  f.reload()
  assert.equal((await f.send(history('responses', 16))).response.status, 200)
  assert.deepEqual(calls(f).slice(3), ['ordinary', 'summary', 'ordinary', 'summary', 'ordinary'])
  assert.ok(f.captures.slice(3).every(({ raw }) => !raw.includes('ORIGINAL_HISTORY_0')))
  assert.match(f.captures.at(-2).raw, /SYNTHETIC_CONTINUATION_1/)
  const saved = await f.state()
  assert.deepEqual([saved.completedSteps, saved.totalCompleted, saved.compressions], [1, 2, 2])
})

test('unrelated errors, disabled auto-compression and a failed summary never replay ordinary work', async (t) => {
  const f = await fixture(t)
  const items = history('responses')
  const initial = await f.state()
  for (const error of [
    { status: 400, text: JSON.stringify({ error: { code: 'session_request_limit_exceeded', message: limitCode } }) },
    { status: 400, text: `not JSON: ${limitCode}` }, { ...rejection, status: 429 },
    { status: 400, text: JSON.stringify({ code: limitCode, proxyDump: 'x'.repeat(70_000) }) },
  ]) {
    f.setOrdinaryMode(error)
    const result = await f.send(items)
    assert.equal(result.response.status, error.status)
    assert.equal(result.text, error.text)
  }
  f.setOrdinaryMode(rejection)
  f.reload({ autoCompress: false, channels: [{ ...f.config.channels[0], historyTurnLimit: 2 }] })
  assert.equal((await f.send(items)).text, rejection.text)
  assert.deepEqual(calls(f), Array(5).fill('ordinary'))
  f.reload({ autoCompress: true, channels: [{ ...f.config.channels[0], historyTurnLimit: 0 }] })
  f.setSummaryMode('http-error')
  await assert.rejects(f.send(items), { code: 'SUMMARY_HTTP_ERROR' })
  assert.deepEqual(calls(f).slice(5), ['ordinary', 'summary'])
  assert.deepEqual(await f.state(), initial)
})

test('preflight cannot send or save a fold that leaves the protected suffix at the cap', async (t) => {
  const f = await fixture(t)
  f.reload({ channels: [{ ...f.config.channels[0], historyTurnLimit: 3 }], preserveRecentMessages: 6 })
  await assert.rejects(f.send(history('responses', 12)), { code: 'NOTHING_FOLDABLE' })
  assert.deepEqual(calls(f), [])
  assert.equal((await f.state()).fold, null)
})
