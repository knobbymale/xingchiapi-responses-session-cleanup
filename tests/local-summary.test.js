import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, history, pair } from './helpers.js'
import { localDigest } from '../lib/local-summary.js'
import { resolveSettings } from '../lib/config.js'

const rejected = (code, status = 400) => ({ status, text: JSON.stringify({ error: { code } }) })
const user = (content) => ({ role: 'user', content })
const assistant = (content) => ({ role: 'assistant', content })

for (const api of ['responses', 'chat-completions']) {
  test(`${api}: local folds make zero summary requests, survive reload, and keep the task and paired tail`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 2, summaryMaxTokens: 256 })
    // Exercise both automatic selection on a capped endpoint and forced local on an uncapped one.
    if (api === 'responses') f.reload({ channels: [{ ...f.config.channels[0], historyTurnLimit: 100 }] })
    else f.reload({ summaryMode: 'local' })
    f.setSummaryMode(rejected('session_request_limit_exceeded'))
    const foldedTools = pair(api, 'folded-tool')
    const tailTools = pair(api, 'tail-tool')
    const items = [{ role: 'system', content: 'keep this instruction' }, user('保留最初的目标'), user('also keep the old flag'), ...foldedTools,
      assistant('edited config.js'), user('keep the public API stable'), ...tailTools, user('继续当前任务')]
    await f.send(items); await f.send(items)
    const sent = f.captures.at(-1).body.input ?? f.captures.at(-1).body.messages
    assert.deepEqual(sent[0], items[0]); assert.deepEqual(sent.slice(2), [...tailTools, items.at(-1)])
    const { fold } = await f.state()
    assert.deepEqual(fold.local, { from: 0 })
    for (const text of ['保留最初的目标', 'also keep the old flag', 'keep the public API stable', 'edited config.js', 'Tools called: read']) assert.ok(fold.summary.includes(text))
    for (const text of ['folded-tool', 'TOOL_RESULT', 'example.txt']) assert.ok(!fold.summary.includes(text))
    f.reload()
    await f.send([...items, assistant('finished'), user('next')])
    const after = await f.state()
    assert.deepEqual([after.compressions, after.totalCompleted, after.completedSteps], [2, 3, 1])
    assert.equal(after.fold.summary.match(/Local digest:/g).length, 1)
    assert.match(after.fold.summary, /保留最初的目标/)
    assert.deepEqual(f.captures.map((e) => e.isSummary), [false, false, false])
  })
}

test('a late summary chunk hitting the session cap switches to local without committing its partial answer or retrying the model', async (t) => {
  const f = await fixture(t, 'responses', { compressEvery: 1, preserveRecentMessages: 2, summaryChunkChars: 4000 })
  const items = history('responses'); items[1] = user('Original goal: ' + 'x'.repeat(10000))
  await f.send(items)
  let chunks = 0
  f.setSummaryMode(() => ++chunks === 1 ? 'success' : rejected('session_request_limit_exceeded', 429))
  await f.send(items)
  assert.deepEqual(f.captures.map((e) => e.isSummary), [false, true, true, false])
  const state = await f.state()
  assert.match(state.fold.summary, /Original goal/)
  assert.doesNotMatch(state.fold.summary, /SYNTHETIC_CONTINUATION/)
  assert.deepEqual([state.totalCompleted, state.compressions], [2, 1])
  f.reload(); await f.send([...items, user('one more item')])
  assert.equal(chunks, 2, 'do not probe the same known-limited session again')
})

test('switching from a saved model summary carries its checkpoint through local folds without reopening old originals', async (t) => {
  const f = await fixture(t, 'responses', { compressEvery: 1, preserveRecentMessages: 2 })
  const items = history('responses'); items[1] = user('MODEL_ONLY_ORIGINAL')
  await f.send(items); await f.send(items)
  const checkpoint = (await f.state()).fold
  f.setSummaryMode(rejected('session_turn_limit_exceeded'))
  for (let cycle = 0; cycle < 3; cycle++) {
    f.reload(); items.push(user(`task ${cycle}`), assistant(`progress ${cycle}`)); await f.send(items)
    const { fold } = await f.state()
    assert.equal(fold.local.from, checkpoint.covered.length)
    assert.match(fold.summary, /SYNTHETIC_CONTINUATION_1/)
    assert.doesNotMatch(fold.summary, /MODEL_ONLY_ORIGINAL/)
    assert.equal(fold.summary.match(/Prior summary:/g).length, 1)
  }
  assert.equal(f.captures.filter((e) => e.isSummary).length, 2)
})

test('local draft is bounded and excludes reasoning and tool payloads; opaque-only prefixes fail closed', () => {
  const thinking = { type: 'reasoning', encrypted_content: 'PRIVATE_REASONING' }
  const items = [user('开始' + '字'.repeat(10000) + '终点'), thinking, { role: 'assistant', reasoning_content: 'PRIVATE_REASONING', content: [{ type: 'output_text', text: 'visible text' }] }, ...pair('responses')]
  const { draft } = localDigest(items, items.length, null, 128)
  assert.ok(draft.length <= 256); assert.match(draft, /开始.*终点/); assert.match(draft, /visible text/)
  assert.doesNotMatch(draft, /PRIVATE_REASONING|TOOL_RESULT|example\.txt/)
  assert.throws(() => localDigest([thinking], 1, null, 128), { code: 'NOTHING_EXTRACTABLE' })
  assert.throws(() => resolveSettings({ summaryMode: 'typo' }), /summaryMode/)
})

test('only explicit session-limit summary rejections permit auto fallback; model-only remains fail-closed', async (t) => {
  const f = await fixture(t, 'responses', { compressEvery: 1, preserveRecentMessages: 2 })
  const items = history('responses'); await f.send(items); const saved = await f.state()
  for (const [summaryMode, mode, code] of [
    ['model', rejected('session_turn_limit_exceeded'), 'SUMMARY_SESSION_LIMIT'],
    ['auto', rejected('insufficient_quota', 429), 'SUMMARY_HTTP_ERROR'],
    ['auto', rejected('session_request_limit_exceeded', 403), 'SUMMARY_HTTP_ERROR'],
    ['auto', 'refusal', 'SUMMARY_INCOMPLETE'],
  ]) {
    f.reload({ summaryMode }); f.setSummaryMode(mode); const before = f.captures.length
    await assert.rejects(f.send(items), { code }); assert.deepEqual(await f.state(), saved)
    assert.deepEqual(f.captures.slice(before).map((e) => e.isSummary), [true])
  }
})
