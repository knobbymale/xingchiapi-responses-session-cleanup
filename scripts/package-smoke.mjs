// Executed by verify-package.mjs inside its extracted, guarded temporary tree.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Config, apply } from './package/index.js'

assert.equal(Config({}).compressEvery, 95)
const captured = []
const events = new Map()
let dispose
const ctx = {
  on(name, fn) { events.set(name, fn); return () => events.delete(name) },
  effect(start) { dispose = start() },
}
const server = createServer(async (request, response) => {
  try {
    const parts = []
    for await (const part of request) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts))
    const summary = body.instructions?.startsWith('Create a concise continuation summary') === true
    captured.push({ body, summary })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: summary ? 'PACKAGED_CONTINUATION' : 'ordinary answer' }] }] }))
  } catch (error) { response.destroy(error) }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const stateDirectory = fileURLToPath(new URL('./state/', import.meta.url))
  const config = { stateDirectory, selectedProviders: ['smoke'], compressEvery: 1, preserveRecentMessages: 2, channels: [{ id: 'isolated', baseURL, api: 'responses' }] }
  const items = [{ role: 'system', content: 'PACKAGED_SYSTEM' }, ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `PACKAGED_PRIVATE_${i}` }))]
  apply(ctx, config)
  async function* adapter() {
    const response = await fetch(baseURL + '/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'x-acp-session': 'isolated-stable-session' }, body: JSON.stringify({ model: 'mock', input: items }) })
    assert.equal((await response.json()).status, 'completed')
    yield 'complete'
  }
  async function send(provider = 'smoke') {
    const stream = events.get('llm/stream')({ provider }, adapter)
    for await (const value of stream) assert.equal(value, 'complete')
  }
  await send()
  await send()
  dispose()
  apply(ctx, { ...config, autoCompress: false })
  await send()
  assert.deepEqual(captured.map((entry) => entry.summary), [false, true, false, false])
  assert.match(JSON.stringify(captured[1].body), /PACKAGED_PRIVATE_0/)
  for (const entry of captured.slice(2)) {
    assert.match(JSON.stringify(entry.body), /PACKAGED_CONTINUATION/)
    assert.ok(!JSON.stringify(entry.body).includes('PACKAGED_PRIVATE_0'))
    assert.deepEqual(entry.body.input[0], items[0])
  }
  await send('unselected')
  assert.deepEqual(captured.at(-1).body.input, items)
  assert.equal(captured.length, 5)
  const files = await readdir(stateDirectory)
  assert.equal(files.length, 1)
  const state = JSON.parse(await readFile(new URL('./state/' + files[0], import.meta.url), 'utf8'))
  assert.equal(state.totalCompleted, 3)
  assert.equal(state.completedSteps, 2)
  assert.equal(state.compressions, 1)
  dispose()
  apply(ctx, { ...config, channels: [{ ...config.channels[0], historyTurnLimit: 100 }] })
  items.push({ role: 'user', content: 'next task' }, { role: 'assistant', content: 'next step' })
  await send()
  assert.deepEqual(captured.slice(5).map((entry) => entry.summary), [false], 'a capped route must fold without a summary request')
  const local = JSON.stringify(captured.at(-1).body.input)
  assert.match(local, /Local digest:/); assert.match(local, /PACKAGED_CONTINUATION/); assert.doesNotMatch(local, /PACKAGED_PRIVATE_0/)
  console.log('Isolated installed archive: schema + real HTTP model summary + reload + zero-call local fold PASS')
} finally {
  dispose?.()
  server.closeAllConnections()
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}
