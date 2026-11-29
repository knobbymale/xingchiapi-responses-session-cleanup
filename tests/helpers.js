import { createServer } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createContextFetch } from '../lib/engine.js'
import { identifySession, digest } from '../lib/wire.js'
import { resolveSettings } from '../lib/config.js'
import { FileStateStore } from '../lib/state.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../.session-state')
export const nativeFetch = globalThis.fetch.bind(globalThis)
export function completion(api, text = 'ordinary answer', reason = 'stop') {
  return api === 'responses'
    ? { id: 'response-id', status: reason === 'stop' ? 'completed' : reason, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }
    : { id: 'completion-id', choices: [{ index: 0, finish_reason: reason, message: { role: 'assistant', content: text } }] }
}
export function sse(api, mode = 'success') {
  if (api === 'responses') {
    const delta = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你好"}\n\n'
    if (mode === 'unfinished') return delta
    if (mode === 'failed') return delta + 'event: response.failed\ndata: {"response":{"status":"failed"}}\n\n'
    if (mode === 'incomplete') return delta + 'event: response.incomplete\ndata: {"response":{"status":"incomplete"}}\n\n'
    const done = 'event: response.completed\ndata: {"response":{"status":"completed"}}\n\n'
    return delta + done + (mode === 'late-error' ? 'event: error\ndata: {"error":{"message":"late error"}}\n\n' : '')
  }
  const delta = 'data: {"choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}\n\n'
  if (mode === 'unfinished') return delta
  if (mode === 'failed') return delta + 'data: {"error":{"message":"failed"}}\n\n'
  const reason = mode === 'incomplete' ? 'length' : mode === 'filtered' ? 'content_filter' : 'stop'
  const choices = (mode === 'two-choices' ? [0, 1] : [0]).map((index) => ({ index, delta: {}, finish_reason: reason }))
  const finish = `data: ${JSON.stringify({ choices })}\n\n`
  return delta + finish + (mode === 'missing-done' ? '' : 'data: [DONE]\n\n') + (mode === 'late-error' ? 'event: error\ndata: {"error":{"message":"late error"}}\n\n' : '')
}

export async function fixture(t, api = 'responses', overrides = {}) {
  await mkdir(root, { recursive: true })
  const stateDirectory = await mkdtemp(join(root, 'test-'))
  const captures = []
  const captured = new EventEmitter()
  let summaryMode = 'success'
  let ordinaryMode
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString()
      let body
      try { body = JSON.parse(raw) } catch { body = raw }
      const protocol = req.url.includes('/chat/completions') ? 'chat-completions' : 'responses'
      const isSummary = (body.instructions ?? body.messages?.[0]?.content ?? '').startsWith('Create a concise continuation summary')
      const entry = { body, raw, headers: req.headers, method: req.method, url: req.url, isSummary }
      captures.push(entry)
      captured.emit('capture', entry)
      const configuredMode = isSummary ? summaryMode : ordinaryMode ?? req.headers['x-test-mode'] ?? (body.stream ? 'sse-success' : 'success')
      const mode = typeof configuredMode === 'function' ? configuredMode(entry, captures) : configuredMode
      if (typeof mode === 'object') { res.writeHead(mode.status, { 'content-type': 'application/json' }); res.end(mode.text); return }
      if (mode === 'http-error') { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"unavailable"}'); return }
      if (mode === 'invalid-json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{broken'); return }
      if (String(mode).startsWith('sse-')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (mode === 'sse-hold') res.write(sse(protocol))
        else res.end(sse(protocol, mode.slice(4)))
        return
      }
      const reason = ['success', 'refusal', 'two-choices'].includes(mode) ? 'stop' : mode
      const text = isSummary ? `SYNTHETIC_CONTINUATION_${captures.filter((item) => item.isSummary).length}` : 'ordinary answer'
      res.writeHead(200, { 'content-type': 'application/json' })
      const result = completion(protocol, text, reason)
      if (mode === 'two-choices') result.choices.push({ ...result.choices[0], index: 1 })
      if (mode === 'refusal') {
        // Some compatible providers return accompanying text as well as an explicit refusal.
        if (protocol === 'responses') result.output[0].content.push({ type: 'refusal', refusal: 'cannot summarize' })
        else result.choices[0].message.refusal = 'cannot summarize'
      }
      res.end(JSON.stringify(result))
    } catch (error) { res.destroy(error) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const config = { stateDirectory, selectedProviders: ['test-provider'], channels: [{ id: 'test', baseURL, api, enabled: true, clearSessionIdentifiers: false }], ...overrides }
  const endpoint = baseURL + (api === 'responses' ? '/responses' : '/chat/completions')
  let fetch = createContextFetch(nativeFetch, config, {}, () => 'test-provider')
  const headers = (id = 'session-A', extra = {}) => ({ authorization: 'Bearer test', 'content-type': 'application/json', 'x-acp-session': id, ...extra })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()))
    assert.equal(dirname(stateDirectory), root, 'only remove the temporary test directory created by this fixture')
    await rm(stateDirectory, { recursive: true, force: true })
  })
  return {
    config, baseURL, endpoint, captures, headers, stateDirectory,
    async waitForCapture(predicate) {
      const existing = captures.findLast(predicate)
      if (existing) return existing
      while (true) {
        const [entry] = await once(captured, 'capture')
        if (predicate(entry)) return entry
      }
    },
    setSummaryMode(mode) { summaryMode = mode },
    setOrdinaryMode(mode) { ordinaryMode = mode },
    reload(changes = {}) { Object.assign(config, changes); fetch = createContextFetch(nativeFetch, config, {}, () => 'test-provider') },
    async send(items, options = {}) {
      const { session = 'session-A', mode, ...rest } = options
      const body = { model: 'mock-model', [api === 'responses' ? 'input' : 'messages']: items, ...rest }
      const response = await fetch(endpoint, { method: 'POST', headers: headers(session, mode ? { 'x-test-mode': mode } : {}), body: JSON.stringify(body) })
      const text = await response.text()
      return { response, text }
    },
    get fetch() { return fetch },
    async state(id = 'session-A', extra = {}) {
      const channel = resolveSettings(config).channels[0]
      const key = digest([identifySession(channel, new Headers(headers(id, extra)), {}), 'test-provider'])
      return new FileStateStore(stateDirectory).load(key)
    },
  }
}

export function history(api, count = 8) {
  const items = [{ role: 'system', content: 'NECESSARY_SYSTEM_INSTRUCTION' }]
  for (let index = 0; index < count; index++) items.push({ role: index % 2 ? 'assistant' : 'user', content: `ORIGINAL_HISTORY_${index}` })
  return items
}
export function pair(api, id = 'call-1') {
  return api === 'responses'
    ? [{ type: 'function_call', call_id: id, name: 'read', arguments: '{"path":"example.txt"}' }, { type: 'function_call_output', call_id: id, output: 'TOOL_RESULT' }]
    : [{ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"example.txt"}' } }] }, { role: 'tool', tool_call_id: id, content: 'TOOL_RESULT' }]
}
