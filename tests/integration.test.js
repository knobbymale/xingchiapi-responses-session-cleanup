import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, history, pair } from './helpers.js'
import { createContextFetch } from '../lib/engine.js'
import { resolveSettings } from '../lib/config.js'
import { identifySession, digest } from '../lib/wire.js'
import { FileStateStore } from '../lib/state.js'

for (const api of ['responses', 'chat-completions']) {
  test(`${api}: captured requests prove two 95-step cycles, reload and no folded originals`, async (t) => {
    const f = await fixture(t, api)
    const items = [{ role: 'system', content: 'NECESSARY_SYSTEM_INSTRUCTION' }]
    for (let step = 1; step <= 191; step++) {
      items.push({ role: step % 2 ? 'user' : 'assistant', content: `PRIVATE_ORDINARY_${step}_END` })
      if ([47, 96, 191].includes(step)) f.reload()
      const before = f.captures.length
      await f.send(items, api === 'responses' ? { instructions: 'NECESSARY_RESPONSES_INSTRUCTIONS' } : {})
      const added = f.captures.slice(before)
      assert.deepEqual(added.map((item) => item.isSummary), [96, 191].includes(step) ? [true, false] : [false], `compression ordering at request ${step}`)
      const outgoing = added.at(-1).body
      const sent = outgoing.input ?? outgoing.messages
      assert.deepEqual(sent[0], items[0])
      if (api === 'responses') assert.equal(outgoing.instructions, 'NECESSARY_RESPONSES_INSTRUCTIONS')
      if (step < 96) assert.deepEqual(sent, items)
      else {
        const covered = step < 191 ? 90 : 185
        assert.equal(sent.length, 2 + step - covered)
        assert.match(JSON.stringify(sent[1]), /SYNTHETIC_CONTINUATION_/)
        assert.deepEqual(sent.slice(2), items.slice(covered + 1))
        for (let old = 1; old <= covered; old++) assert.ok(!JSON.stringify(sent).includes(`PRIVATE_ORDINARY_${old}_END`), `folded item ${old} leaked at step ${step}`)
      }
      const state = await f.state()
      assert.equal(state.totalCompleted, step)
      assert.equal(state.completedSteps, step <= 95 ? step : step <= 190 ? step - 95 : 1)
      assert.equal(state.compressions, step < 96 ? 0 : step < 191 ? 1 : 2)
    }
    const summaries = f.captures.filter((entry) => entry.isSummary)
    assert.equal(summaries.length, 2)
    assert.match(summaries[0].raw, /PRIVATE_ORDINARY_1_END/, 'summary is allowed to read the folded originals')
    assert.match(summaries[1].raw, /SYNTHETIC_CONTINUATION_1/, 'next summary includes the previous summary')
    assert.ok(!summaries[1].raw.includes('PRIVATE_ORDINARY_1_END'), 'old original is not summarized twice')
    assert.equal(summaries[0].body.stream, false)
    assert.equal(summaries[0].headers['x-acp-session'], undefined)
  })

  test(`${api}: requests, not user messages; sessions are isolated and credential rotation retains state`, async (t) => {
    const f = await fixture(t, api)
    const items = history(api)
    await f.send(items)
    await f.send(items)
    f.reload()
    await f.send(items)
    await f.send(items, { session: 'session-B' })
    assert.equal((await f.state()).completedSteps, 3)
    assert.equal((await f.state('session-B')).completedSteps, 1)
    const response = await f.fetch(f.endpoint, { method: 'POST', headers: f.headers('session-A', { authorization: 'Bearer different' }), body: JSON.stringify({ model: 'mock', [api === 'responses' ? 'input' : 'messages']: items }) })
    await response.text()
    assert.equal((await f.state('session-A', { authorization: 'Bearer different' })).completedSteps, 4)
    assert.equal((await f.state()).completedSteps, 4)
  })

  test(`${api}: JSON/SSE completion and errors are counted conservatively`, async (t) => {
    const f = await fixture(t, api)
    const items = history(api)
    const failures = api === 'responses'
      ? ['http-error', 'invalid-json', 'failed', 'incomplete', 'sse-unfinished', 'sse-failed', 'sse-incomplete', 'sse-late-error']
      : ['http-error', 'invalid-json', 'length', 'content_filter', 'unknown_reason', 'sse-unfinished', 'sse-failed', 'sse-incomplete', 'sse-filtered', 'sse-missing-done', 'sse-late-error']
    for (const mode of failures) {
      await f.send(items, { mode })
      assert.equal((await f.state()).completedSteps, 0, `${mode} must not count`)
    }
    for (const mode of ['success', 'sse-success', ...(api === 'chat-completions' ? ['tool_calls', 'function_call'] : [])]) {
      await f.send(items, { mode })
    }
    assert.equal((await f.state()).completedSteps, api === 'responses' ? 2 : 4)
  })

  test(`${api}: actual HTTP stream cancellation and summary abort retain the saved cycle`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 2 })
    const items = history(api)
    const body = JSON.stringify({ model: 'mock', [api === 'responses' ? 'input' : 'messages']: items })
    for (const method of ['cancel', 'abort']) {
      const abort = new AbortController()
      const response = await f.fetch(f.endpoint, { method: 'POST', headers: f.headers('session-A', { 'x-test-mode': 'sse-hold' }), body, signal: abort.signal })
      const reader = response.body.getReader()
      assert.equal((await reader.read()).done, false)
      assert.equal((await f.state()).completedSteps, 0, 'even a terminal marker on an open connection is not completion')
      if (method === 'cancel') await reader.cancel('consumer cancelled')
      else { abort.abort(new Error('user cancelled')); await reader.read().catch(() => {}) }
      assert.equal((await f.state()).completedSteps, 0)
      f.reload()
    }
    await f.send(items)
    const checkpoint = await f.state()
    f.setSummaryMode('sse-hold')
    const abort = new AbortController()
    const attempt = f.fetch(f.endpoint, { method: 'POST', headers: f.headers(), body, signal: abort.signal })
    // Abort only after the real server captures the summary; no timing sleep.
    await f.waitForCapture((entry) => entry.isSummary)
    abort.abort(new Error('summary cancelled'))
    await assert.rejects(attempt)
    assert.deepEqual(await f.state(), checkpoint)
    assert.equal(f.captures.filter((entry) => !entry.isSummary).length, 3, 'no ordinary send follows cancelled summary')
    f.setSummaryMode('success')
    f.reload()
    await f.send(items)
    assert.equal((await f.state()).completedSteps, 1)
    assert.equal((await f.state()).compressions, 1)
  })

  test(`${api}: cancelling a pending read after a terminal frame cannot complete a cycle`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 2 })
    const items = history(api)
    const response = await f.fetch(f.endpoint, { method: 'POST', headers: f.headers('session-A', { 'x-test-mode': 'sse-hold' }), body: JSON.stringify({ model: 'mock', stream: true, [api === 'responses' ? 'input' : 'messages']: items }) })
    const reader = response.body.getReader()
    let text = ''
    const terminal = api === 'responses' ? '"status":"completed"}}\n\n' : 'data: [DONE]\n\n'
    while (!text.includes(terminal)) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false, 'server must leave the connection open after the terminal frame')
      text += new TextDecoder().decode(chunk.value)
    }
    const pending = reader.read()
    await new Promise((resolve) => setImmediate(resolve)) // the underlying read is waiting for EOF
    await reader.cancel('user stopped reading')
    assert.equal((await pending).done, true)
    f.reload()
    await f.send(items) // wait for any preceding state write; must not trigger a summary
    assert.deepEqual(f.captures.map((entry) => entry.isSummary), [false, false])
    assert.equal((await f.state()).totalCompleted, 1)
  })

  test(`${api}: summary failure blocks ordinary traffic; retry, saved fold and divergence fail closed`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 2 })
    const items = history(api)
    await f.send(items)
    const checkpoint = await f.state()
    for (const mode of ['http-error', 'invalid-json', 'incomplete', 'refusal']) {
      f.setSummaryMode(mode)
      const before = f.captures.length
      await assert.rejects(f.send(items), /SUMMARY_/)
      assert.deepEqual(f.captures.slice(before).map((entry) => entry.isSummary), [true])
      assert.deepEqual(await f.state(), checkpoint, 'failed summary must not reset count or save a partial fold')
    }
    f.setSummaryMode('success')
    await f.send(items, { mode: 'http-error' })
    assert.equal((await f.state()).completedSteps, 0, 'saved compression resets; failed ordinary request does not count')
    assert.equal((await f.state()).compressions, 1)
    f.reload()
    const beforeRetry = f.captures.length
    await f.send(items)
    assert.deepEqual(f.captures.slice(beforeRetry).map((entry) => entry.isSummary), [false], 'saved fold is reused after reload without another summary')
    assert.ok(!f.captures.at(-1).raw.includes('ORIGINAL_HISTORY_0'))
    const diverged = structuredClone(items)
    diverged[1].content = 'edited folded original'
    const beforeFork = f.captures.length
    await assert.rejects(f.send(diverged), { code: 'HISTORY_DIVERGED' })
    assert.equal(f.captures.length, beforeFork)
    await assert.rejects(f.send(items.slice(-2)), { code: 'HISTORY_DIVERGED' })
    assert.equal(f.captures.length, beforeFork)
    await f.send(diverged, { session: 'new-fork' })
    assert.equal((await f.state('new-fork')).completedSteps, 1)
  })

  test(`${api}: retained tools stay paired across the compression boundary`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 2 })
    const tools = pair(api)
    const items = [...history(api, 3), ...tools, { role: 'user', content: 'current request' }]
    await f.send(items)
    await f.send(items)
    const sent = f.captures.at(-1).body.input ?? f.captures.at(-1).body.messages
    assert.deepEqual(sent.slice(-3), [...tools, items.at(-1)], 'cutoff must move back to include both call and result')
    assert.ok(!f.captures.filter((entry) => entry.isSummary)[0].raw.includes('TOOL_RESULT'), 'retained tool group must not be partially folded')
    const invalid = [...history(api), tools[1]]
    const before = f.captures.length
    await assert.rejects(f.send(invalid, { session: 'bad-tools' }), { code: 'INVALID_TOOL_PAIR' })
    assert.equal(f.captures.length, before)
  })

  test(`${api}: folded tool pairs use the real kernel and disappear together`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 1 })
    const tools = pair(api)
    const items = [...history(api, 2), ...tools, { role: 'user', content: 'recent-1' }, { role: 'assistant', content: 'recent-2' }]
    await f.send(items)
    await f.send(items)
    const ordinary = f.captures.at(-1)
    assert.ok(!ordinary.raw.includes('TOOL_RESULT'))
    assert.ok(!ordinary.raw.includes('call-1'))
    assert.match(f.captures.find((entry) => entry.isSummary).raw, /TOOL_RESULT/)
    assert.equal((await f.state()).compressions, 1)
  })

  test(`${api}: chunked summaries commit atomically and never count as ordinary requests`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 2, summaryChunkChars: 4000 })
    const items = history(api)
    items[1].content = 'LONG_PRIVATE_PREFIX_' + 'x'.repeat(10000)
    await f.send(items)
    const checkpoint = await f.state()
    f.setSummaryMode((_entry, captures) => captures.filter((entry) => entry.isSummary).length === 2 ? 'http-error' : 'success')
    await assert.rejects(f.send(items), { code: 'SUMMARY_HTTP_ERROR' })
    assert.deepEqual(await f.state(), checkpoint)
    assert.deepEqual(f.captures.map((entry) => entry.isSummary), [false, true, true])
    f.setSummaryMode('success')
    f.reload()
    const start = f.captures.length
    await f.send(items)
    const retry = f.captures.slice(start)
    assert.ok(retry.length >= 4, 'long history must require multiple real summary requests')
    assert.ok(retry.slice(0, -1).every((entry) => entry.isSummary))
    assert.equal(retry.at(-1).isSummary, false)
    assert.match(retry[1].raw, /SYNTHETIC_CONTINUATION_3/, 'later chunks merge the preceding summary')
    assert.ok(!retry.at(-1).raw.includes('LONG_PRIVATE_PREFIX_'))
    assert.equal((await f.state()).totalCompleted, 2)
    assert.equal((await f.state()).completedSteps, 1)
    assert.equal((await f.state()).compressions, 1)
  })

  test(`${api}: disabling autoCompress cannot reintroduce a saved folded prefix`, async (t) => {
    const f = await fixture(t, api, { compressEvery: 1, preserveRecentMessages: 2 })
    const items = history(api)
    await f.send(items)
    await f.send(items)
    f.reload({ autoCompress: false })
    await f.send(items)
    assert.ok(!f.captures.at(-1).raw.includes('ORIGINAL_HISTORY_0'))
    assert.equal(f.captures.filter((entry) => entry.isSummary).length, 1)
  })
}

test('Chat JSON and SSE must finish every requested choice to count one request', async (t) => {
  const f = await fixture(t, 'chat-completions')
  const items = history('chat-completions')
  for (const mode of ['success', 'sse-success']) {
    await f.send(items, { n: 2, mode }) // upstream returns only choice 0, even with [DONE]
    assert.equal((await f.state()).completedSteps, 0, `${mode}: missing choice 1`)
  }
  for (const [count, mode] of ['two-choices', 'sse-two-choices'].entries()) {
    await f.send(items, { n: 2, mode })
    assert.equal((await f.state()).completedSteps, count + 1, `${mode}: two choices are one step`)
  }
})

test('Chat summary token fields follow ordinary requests or an explicit channel override', async (t) => {
  const f = await fixture(t, 'chat-completions', { compressEvery: 1, preserveRecentMessages: 2 })
  const cases = [
    { field: 'auto', extra: {}, expected: 'max_completion_tokens' },
    { field: 'auto', extra: { max_tokens: 512 }, expected: 'max_tokens' },
    { field: 'auto', extra: { max_completion_tokens: 512 }, expected: 'max_completion_tokens' },
    { field: 'max_tokens', extra: { max_completion_tokens: 512 }, expected: 'max_tokens' },
    { field: 'max_completion_tokens', extra: { max_tokens: 512 }, expected: 'max_completion_tokens' },
  ]
  for (const [index, row] of cases.entries()) {
    f.reload({ channels: [{ ...f.config.channels[0], summaryTokenField: row.field }] })
    const options = { session: `token-case-${index}`, ...row.extra }
    await f.send(history('chat-completions'), options)
    await f.send(history('chat-completions'), options)
    const summary = f.captures.at(-2)
    assert.equal(summary.isSummary, true)
    assert.equal(summary.body[row.expected], f.config.summaryMaxTokens ?? 4096)
    assert.equal(summary.body[row.expected === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'], undefined)
    assert.equal(summary.body.tools, undefined)
    assert.equal(summary.body.stream, false)
    assert.equal(summary.headers.authorization, 'Bearer test')
  }
})

test('compression persistence failure blocks ordinary traffic and retries without losing the cycle', async (t) => {
  const f = await fixture(t, 'responses', { compressEvery: 1, preserveRecentMessages: 2 })
  const items = history('responses')
  await f.send(items)
  const checkpoint = await f.state()
  const save = FileStateStore.prototype.save
  const failure = Object.assign(new Error('injected state write failure'), { code: 'EIO' })
  FileStateStore.prototype.save = async function (key, state) {
    if (this.directory === f.stateDirectory && state.compressions > 0) throw failure
    return save.call(this, key, state)
  }
  const before = f.captures.length
  try {
    await assert.rejects(f.send(items), /injected state write failure/)
    assert.deepEqual(f.captures.slice(before).map((entry) => entry.isSummary), [true])
    assert.deepEqual(await f.state(), checkpoint)
  } finally { FileStateStore.prototype.save = save }
  f.reload()
  await f.send(items)
  assert.deepEqual(f.captures.slice(before).map((entry) => entry.isSummary), [true, true, false])
  assert.equal((await f.state()).completedSteps, 1)
  assert.equal((await f.state()).compressions, 1)
  assert.ok(!f.captures.at(-1).raw.includes('ORIGINAL_HISTORY_0'))
})

test('completed request count write failure keeps a durable lock across reload', async (t) => {
  const f = await fixture(t)
  const save = FileStateStore.prototype.save
  FileStateStore.prototype.save = async function (key, state) {
    if (this.directory === f.stateDirectory) throw Object.assign(new Error('injected count write failure'), { code: 'EIO' })
    return save.call(this, key, state)
  }
  try { await assert.rejects(f.send(history('responses')), { code: 'COMPLETION_SAVE_FAILED' }) }
  finally { FileStateStore.prototype.save = save }
  assert.equal(f.captures.length, 1, 'upstream did complete one ordinary request')
  const channel = resolveSettings(f.config).channels[0]
  const key = digest([identifySession(channel, new Headers(f.headers()), {}), 'test-provider'])
  assert.equal(JSON.parse(await readFile(join(f.stateDirectory, `${key}.json.lock`), 'utf8')).pid, process.pid)
  for (let reload = 0; reload < 2; reload++) {
    f.reload()
    await assert.rejects(f.send(history('responses')), { code: 'STATE_BUSY' })
    assert.equal(f.captures.length, 1, 'stale count cannot permit another ordinary request')
  }
})

test('legacy Chat calls fold together, and native Responses reasoning bursts remain intact', async (t) => {
  const chat = await fixture(t, 'chat-completions', { compressEvery: 1, preserveRecentMessages: 1 })
  const legacy = [{ role: 'assistant', content: null, function_call: { name: 'read', arguments: '{}' } }, { role: 'function', name: 'read', content: 'PRIVATE_LEGACY_RESULT' }]
  const chatItems = [...history('chat-completions', 2), ...legacy, { role: 'user', content: 'now' }]
  await chat.send(chatItems)
  await chat.send(chatItems)
  assert.ok(!chat.captures.at(-1).raw.includes('PRIVATE_LEGACY_RESULT'))
  assert.ok(!chat.captures.at(-1).raw.includes('function_call'))
  assert.match(chat.captures.find((entry) => entry.isSummary).raw, /PRIVATE_LEGACY_RESULT/)
  const responses = await fixture(t, 'responses', { compressEvery: 1, preserveRecentMessages: 2 })
  const burst = [
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'PRIVATE_REASONING' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'calling tools' }] },
    { type: 'custom_tool_call', call_id: 'custom-1', name: 'read', input: 'source' },
    { type: 'computer_call', call_id: 'computer-1', action: { type: 'click', x: 1, y: 2 } },
    { type: 'custom_tool_call_output', call_id: 'custom-1', output: 'CUSTOM_RESULT' },
    { type: 'computer_call_output', call_id: 'computer-1', output: { type: 'computer_screenshot', image_url: 'https://example.test/image.png' } },
  ]
  const responseItems = [...history('responses', 2), ...burst, { role: 'user', content: 'now' }]
  await responses.send(responseItems)
  await responses.send(responseItems)
  const sent = responses.captures.at(-1).body.input
  assert.deepEqual(sent.slice(-7), [...burst, responseItems.at(-1)])
  assert.ok(!responses.captures.find((entry) => entry.isSummary).raw.includes('PRIVATE_REASONING'))
})

test('state corruption blocks traffic rather than starting a fresh cycle', async (t) => {
  const f = await fixture(t)
  await f.send(history('responses'))
  const channel = resolveSettings(f.config).channels[0]
  const key = digest([identifySession(channel, new Headers(f.headers()), {}), 'test-provider'])
  const path = join(f.stateDirectory, `${key}.json`)
  const saved = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, '{corrupt')
  const count = f.captures.length
  await assert.rejects(f.send(history('responses')), { code: 'STATE_UNREADABLE' })
  assert.equal(f.captures.length, count)
  await writeFile(path, JSON.stringify({ ...saved, completedSteps: -1 }))
  await assert.rejects(f.send(history('responses')), { code: 'STATE_CORRUPT' })
  assert.equal(f.captures.length, count)
})

test('missing fold or inconsistent saved counters block replay after reload', async (t) => {
  const f = await fixture(t, 'responses', { compressEvery: 1, preserveRecentMessages: 2 })
  const items = history('responses')
  await f.send(items)
  await f.send(items)
  const saved = await f.state()
  assert.ok(saved.fold && saved.compressions === 1)
  const channel = resolveSettings(f.config).channels[0]
  const key = digest([identifySession(channel, new Headers(f.headers()), {}), 'test-provider'])
  const path = join(f.stateDirectory, `${key}.json`)
  const before = f.captures.length
  for (const bad of [{ fold: null }, { completedSteps: 3 }, { compressions: 0 }, { compressions: 2 }, { zeroStepCompressions: 1 }, { zeroStepCompressions: -1 },
    { fold: { ...saved.fold, local: { from: saved.fold.covered.length } } }, { fold: { ...saved.fold, local: { from: 1 } } }]) {
    await writeFile(path, JSON.stringify({ ...saved, ...bad }))
    f.reload({ autoCompress: false })
    await assert.rejects(f.send(items), { code: 'STATE_CORRUPT' })
    assert.equal(f.captures.length, before, 'corrupt state must not forward the original history')
  }
})

test('channels are independently enabled, cleaned, and counted with custom session headers', async (t) => {
  const f = await fixture(t)
  const channels = [
    { id: 'clean', baseURL: f.baseURL, api: 'responses', clearSessionIdentifiers: true, sessionHeader: 'x-stable-chat' },
    { id: 'plain', baseURL: f.baseURL, api: 'chat-completions', clearSessionIdentifiers: false },
    { id: 'disabled', baseURL: f.baseURL + '/disabled', api: 'responses', enabled: false },
  ]
  const config = { stateDirectory: f.stateDirectory, selectedProviders: ['test-provider'], channels }
  const fetch = createContextFetch(globalThis.fetch, config, {}, () => 'test-provider')
  const headers = f.headers('same-id', { 'x-stable-chat': 'same-id', 'session_id': 'same-id', 'x-client-request-id': 'random-request', 'x-other': 'keep' })
  const common = { model: 'mock', prompt_cache_key: 'cache', metadata: { session_id: 'same-id', conversation_id: 'same-conversation', unrelated: 'keep' }, session_id: 'same-id', conversation_id: 'same-conversation' }
  for (const channel of channels) {
    const endpoint = channel.baseURL + (channel.api === 'responses' ? '/responses' : '/chat/completions')
    const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ ...common, [channel.api === 'responses' ? 'input' : 'messages']: history(channel.api) }) })
    await response.text()
    const sent = f.captures.at(-1)
    assert.equal(sent.headers.authorization, 'Bearer test')
    assert.equal(sent.headers['x-other'], 'keep')
    if (channel.id === 'clean') {
      for (const key of ['x-acp-session', 'x-stable-chat', 'session_id', 'x-client-request-id']) assert.equal(sent.headers[key], undefined)
      for (const key of ['prompt_cache_key', 'session_id', 'conversation_id']) assert.equal(sent.body[key], undefined)
      assert.deepEqual(sent.body.metadata, { unrelated: 'keep' })
    } else {
      assert.equal(sent.headers['x-acp-session'], 'same-id')
      assert.equal(sent.body.prompt_cache_key, 'cache')
      assert.equal(sent.body.metadata.session_id, 'same-id')
    }
  }
  const settings = resolveSettings(config)
  const a = digest([identifySession(settings.channels[0], new Headers(headers), common), 'test-provider'])
  const b = digest([identifySession(settings.channels[1], new Headers(headers), common), 'test-provider'])
  assert.notEqual(a, b)
  assert.equal(JSON.parse(await readFile(join(f.stateDirectory, `${a}.json`))).completedSteps, 1)
  assert.equal(JSON.parse(await readFile(join(f.stateDirectory, `${b}.json`))).completedSteps, 1)
})
