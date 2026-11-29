import test from 'node:test'
import assert from 'node:assert/strict'
import { completion, fixture, history, sse } from './helpers.js'
import { createContextFetch } from '../lib/engine.js'
import { observeResponse, createSseObserver } from '../lib/response.js'
import { matchChannel, resolveSettings, Config } from '../lib/config.js'
import { compressionCutoff, identifySession, readHistory } from '../lib/wire.js'
import { apply } from '../index.js'

const encoder = new TextEncoder()
for (const api of ['responses', 'chat-completions']) {
  test(`${api}: terminal SSE followed by error or cancellation must not count`, async () => {
    for (const mode of ['error', 'cancel']) {
      let pulls = 0
      const source = new ReadableStream({ pull(controller) {
        if (++pulls === 1) controller.enqueue(encoder.encode(sse(api)))
        else if (mode === 'error') controller.error(new Error('connection reset after terminal event'))
      } }, { highWaterMark: 0 })
      const results = []
      const response = await observeResponse(new Response(source, { headers: { 'content-type': 'text/event-stream' } }), api, async (success) => results.push(success))
      if (mode === 'error') await assert.rejects(response.text(), /connection reset/)
      else {
        const reader = response.body.getReader()
        await reader.read()
        assert.deepEqual(results, [], 'terminal marker is not EOF')
        await reader.cancel('consumer cancelled')
      }
      assert.deepEqual(results, [false])
    }
  })

  test(`${api}: SSE parser handles fragmented UTF-8, BOM, CRLF/CR and multiple choices`, () => {
    for (const separator of ['\n', '\r\n', '\r']) {
      const observer = createSseObserver(api)
      const bytes = encoder.encode('\ufeff' + sse(api).replaceAll('\n', separator))
      for (const byte of bytes) observer.push(new Uint8Array([byte]))
      assert.equal(observer.end(), true, `SSE separator ${JSON.stringify(separator)}`)
    }
    if (api === 'chat-completions') {
      const observer = createSseObserver(api)
      observer.push(encoder.encode('data: {"choices":[{"index":0,"finish_reason":"stop"},{"index":1,"finish_reason":null}]}\n\ndata: [DONE]\n\n'))
      assert.equal(observer.end(), false, 'one unfinished choice prevents success')
    }
  })
}

test('large SSE completion events count; malformed or unfinished choices cannot hide behind a terminal marker', () => {
  const large = 'x'.repeat(2 * 1024 * 1024 + 100)
  for (const api of ['responses', 'chat-completions']) {
    const observer = createSseObserver(api)
    const payload = api === 'responses'
      ? `event: response.completed\ndata: ${JSON.stringify({ response: completion(api, large) })}\n\n`
      : `data: ${JSON.stringify(completion(api, large))}\n\ndata: [DONE]\n\n`
    observer.push(encoder.encode(payload))
    assert.equal(observer.end(), true, 'a successful large terminal event must not be silently dropped')
    for (const suffix of ['event: error\ndata: {"error":', 'data: {broken}\n', 'data: {broken}\n\n', 'event: error\ndata: broken\n\n', 'data: null\n\n', ...(api === 'chat-completions' ? ['data: {"choices":{}}\n\n', 'data: {"choices":[null]}\n\n', 'data: {"choices":[{"index":1,"finish_reason":null}]}\n\n'] : [])]) {
      const invalid = createSseObserver(api)
      invalid.push(encoder.encode(sse(api) + suffix))
      assert.equal(invalid.end(), false)
    }
  }
})

test('only enabled, exact POST channels are intercepted; pass-through preserves input/init identity', async () => {
  const settings = resolveSettings({ channels: [{ id: 'enabled', baseURL: 'https://example.test/v1', api: 'responses' }, { id: 'disabled', baseURL: 'https://other.test/v1', api: 'responses', enabled: false }] })
  assert.ok(matchChannel(settings.channels, 'https://example.test/v1/responses?probe=1', 'post'))
  assert.equal(matchChannel(settings.channels, 'https://example.test/v1/responses/', 'POST'), undefined)
  for (const [url, method] of [['https://example.test/v1/responses-extra', 'POST'], ['https://example.test/v1/responses', 'GET'], ['https://other.test/v1/responses', 'POST'], ['https://example.test.evil/v1/responses', 'POST'], ['https://example.test/v1/chat/completions', 'POST']]) {
    const init = { method, headers: { 'session_id': 'keep' }, ...(method === 'POST' ? { body: 'not json' } : {}) }
    const input = new URL(url)
    const marker = new Response('untouched')
    let calls = 0
    const wrapped = createContextFetch(async (actualInput, actualInit) => { calls++; assert.equal(actualInput, input); assert.equal(actualInit, init); return marker }, { selectedProviders: ['active'], channels: [{ id: 'enabled', baseURL: 'https://example.test/v1' }] }, {}, () => 'active')
    assert.equal(await wrapped(input, init), marker)
    assert.equal(calls, 1)
  }
  const input = new Request('https://example.test/v1/responses', { method: 'POST', body: 'raw text' })
  const wrapped = createContextFetch(async (actual) => { assert.equal(actual, input); return new Response('pass') }, { enabled: false })
  assert.equal(await (await wrapped(input)).text(), 'pass')
})

test('configuration schema defaults and rejects unsafe channels and random request ID headers', () => {
  assert.equal(Config({}).compressEvery, 95)
  const bad = [
    { channels: [{ id: 'x', baseURL: 'http://example.test' }] },
    { channels: [{ id: 'x', baseURL: 'https://example.test?v=1' }] },
    { channels: [{ id: 'x', baseURL: 'https://a.test' }, { id: 'x', baseURL: 'https://b.test' }] },
    { channels: [{ id: 'a', baseURL: 'https://a.test' }, { id: 'b', baseURL: 'https://a.test/' }] },
    { channels: [{ id: 'a', baseURL: 'https://a.test', sessionHeader: 'x-client-request-id' }] },
    { channels: [{ id: 'a', baseURL: 'https://a.test', sessionHeader: 'Authorization' }] },
    { compressEvery: 0 }, { preserveRecentMessages: 0 }, { summaryMaxTokens: 127 },
  ]
  for (const config of bad) assert.throws(() => resolveSettings(config))
  const channel = resolveSettings({ channels: [{ id: 'a', baseURL: 'https://a.test' }] }).channels[0]
  assert.throws(() => identifySession(channel, new Headers({ 'x-client-request-id': 'random-per-request' }), {}), { code: 'SESSION_ID_REQUIRED' })
  assert.equal(identifySession(channel, new Headers({ 'x-acp-session': 'stable' }), {}), identifySession(channel, new Headers(), { metadata: { session_id: 'stable' } }))
})

test('Request inputs, metadata session IDs and invalid body failures are handled before sending', async (t) => {
  const f = await fixture(t)
  const body = { model: 'mock', metadata: { session_id: 'from-metadata' }, input: history('responses') }
  const response = await f.fetch(new Request(f.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  assert.equal((await response.json()).status, 'completed')
  assert.equal(f.captures.length, 1)
  for (const bad of ['{broken', '[]', 'null']) await assert.rejects(f.fetch(f.endpoint, { method: 'POST', headers: f.headers(), body: bad }), { code: 'INVALID_JSON' })
  await assert.rejects(f.fetch(f.endpoint, { method: 'POST', headers: { 'x-client-request-id': 'random' }, body: JSON.stringify(body).replace('"session_id"', '"not-session"') }), { code: 'SESSION_ID_REQUIRED' })
  for (const extra of [{ previous_response_id: 'previous' }, { conversation: 'conversation' }, { background: true }]) await assert.rejects(f.send(history('responses'), extra), /UNSUPPORTED/)
  assert.equal(f.captures.length, 1)
})

test('legacy Chat function calls and outputs remain paired', () => {
  const items = [{ role: 'user', content: 'old' }, { role: 'assistant', content: null, function_call: { name: 'read', arguments: '{}' } }, { role: 'function', name: 'read', content: 'legacy result' }, { role: 'user', content: 'now' }]
  const history = readHistory({ messages: items }, 'chat-completions')
  assert.equal(compressionCutoff(history, 2), 1, 'legacy function call must stay with its output')
  assert.throws(() => readHistory({ messages: [items[0], items[2]] }, 'chat-completions'), { code: 'INVALID_TOOL_PAIR' })
})

test('media and Responses reasoning are not split across a retained boundary', () => {
  const media = readHistory({ input: [{ role: 'user', content: 'old' }, { role: 'user', content: [{ type: 'input_image', image_url: 'https://example.test/image.png' }] }, { role: 'user', content: 'now' }] }, 'responses')
  assert.equal(compressionCutoff(media, 1), 1)
  const reasoning = readHistory({ input: [{ role: 'user', content: 'old' }, { type: 'reasoning', summary: [{ type: 'summary_text', text: 'analysis' }] }, { role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }, { role: 'user', content: 'now' }] }, 'responses')
  assert.equal(compressionCutoff(reasoning, 2), 1)
})

test('plugin apply/dispose is reversible without installing into DSH', async () => {
  const native = globalThis.fetch
  let dispose
  const logs = []
  const ctx = { on() { return () => {} }, effect(fn) { dispose = fn() }, logger: { info(text) { logs.push(text) } } }
  try {
    apply(ctx, { selectedProviders: ['active'], channels: [] })
    const wrapper = globalThis.fetch
    assert.notEqual(wrapper, native)
    assert.throws(() => apply(ctx, { selectedProviders: ['active'], channels: [] }), /already installed/)
    dispose()
    assert.equal(globalThis.fetch, native)
    assert.match(logs[0], /billion-context/)
  } finally { dispose?.(); globalThis.fetch = native }
})
