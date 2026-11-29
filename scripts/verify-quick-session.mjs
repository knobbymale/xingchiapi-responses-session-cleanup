// Optional compatibility smoke: pass the node_modules of a DSH installation.
// Only a synthetic detached Session is created; no live profile or storage is opened.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { quickCommand } from '../lib/quick-compact.js'

if (!process.argv[2]) throw Error('Usage: node scripts/verify-quick-session.mjs <DSH node_modules>')
const require = createRequire(join(resolve(process.argv[2]), '@deepseek-ai/dsh-session/package.json'))
const load = (name) => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
const { Session } = await load('dsh-session')
const { createUserMessage, createAssistantMessage } = await load('dsh-llm')
const { TokenMeter } = await load('dsh-token-meter')
const session = Session.create('quick-compact-isolated', [])
const text = (text) => [{ type: 'text', text }]
for (let i = 0; i < 115; i++) {
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: text(`历史任务 ${i}。保留 src/parser.ts 的接口。`) }), { surfaceOp: 'append' })
  session.append('assistant/message', { turn: i, step: 0, stream: [], message: createAssistantMessage({ source: { provider: 'mock', model: 'test' }, content: text(`第 ${i} 步检查结果。` + '这是一段仅用于验证的历史回复。'.repeat(8)) }) }, { surfaceOp: 'append' })
}
const original = session.deriveMessages(), count = session.seq
let persisted
const estimate = (m) => TokenMeter.prototype.estimateMessage(m)
const ctx = { sessions: { async flush(s) { persisted = JSON.parse(JSON.stringify(s.snapshotEvents())) } }, tokenMeter: {
  measure: (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: estimate(s.deriveEventMessage(s.eventAt(seq))) })) }), estimateMessage: estimate,
} }
const signal = new AbortController().signal
const reply = await quickCommand(ctx, { selectedProviders: ['mock'] }).handler({ rawInput: '', signal, agent: { session, options: { provider: 'mock' }, runMaintenance: (fn) => fn(signal) } })
assert.equal(reply.kind, 'success', reply.text); assert.match(reply.text, /115 → 3 轮/); assert.equal(session.seq, count + 1)
const restored = Session.create(session.id, persisted)
assert.deepEqual(restored.deriveMessages(), session.deriveMessages()); assert.deepEqual(restored.deriveMessages().slice(-6), original.slice(-6))
console.log('Detached DSH Session + replayed log + native message estimates:', reply.text)
