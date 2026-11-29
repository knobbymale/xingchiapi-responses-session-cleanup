// Optional compatibility smoke: pass the node_modules of a DSH installation.
// Only a synthetic detached Session is created; no live profile or storage is opened.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve, join, dirname } from 'node:path'
import { mkdtemp, readFile, writeFile, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { quickCommand } from '../lib/quick-compact.js'

if (!process.argv[2]) throw Error('Usage: node scripts/verify-quick-session.mjs <DSH node_modules>')
const require = createRequire(join(resolve(process.argv[2]), '@deepseek-ai/dsh-session/package.json'))
const load = (name) => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
const { Session } = await load('dsh-session')
const { createUserMessage, createAssistantMessage } = await load('dsh-llm')
const { TokenMeter } = await load('dsh-token-meter')
const { sessionFormatCatalog: codec } = await load('dsh-session-format-catalog')
const session = Session.create('quick-compact-isolated', [])
const text = (text) => [{ type: 'text', text }]
for (let i = 0; i < 115; i++) {
  const turn = i + 1, step = 1
  session.append('turn/start', { turn, trigger: { kind: 'prompt' } })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: text(`历史任务 ${i}。保留 src/parser.ts 的接口。`) }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step })
  session.append('assistant/message', { turn, step, stream: [], message: createAssistantMessage({ source: { provider: 'mock', model: 'test' }, content: text(`第 ${i} 步检查结果。` + '这是一段仅用于验证的历史回复。'.repeat(8)) }) }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step, reason: { kind: 'complete' } })
  session.append('turn/end', { turn, reason: { kind: 'complete' } })
}
const original = session.deriveMessages(), count = session.seq
const file = join(await mkdtemp(join(tmpdir(), 'dsh-quick-codec-')), 'synthetic.jsonl')
try {
  const estimate = (m) => TokenMeter.prototype.estimateMessage(m)
  const ctx = { sessions: { async flush(s) {
    const rows = [codec.encodeCurrentHeader({ ...s.header, delegationDepth: s.header.delegationDepth ?? 0 }, s.inheritedEventCount), ...s.snapshotEvents().map((e) => codec.encodeCurrentEvent(e))]
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600, flush: true })
    return true
  } }, tokenMeter: {
    measure: (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: estimate(s.deriveEventMessage(s.eventAt(seq))) })) }), estimateMessage: estimate,
  } }
  await ctx.sessions.flush(session) // independently verify the unmodified synthetic fixture
  const signal = new AbortController().signal
  const reply = await quickCommand(ctx, { selectedProviders: ['mock'] }).handler({ rawInput: '', signal, agent: { session, options: { provider: 'mock' }, runMaintenance: (fn) => fn(signal) } })
  assert.equal(reply.kind, 'success', reply.text); assert.match(reply.text, /115 → 3 轮/); assert.equal(session.seq, count + 1)
  const [header, ...rows] = (await readFile(file, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line))
  const reader = codec.createRestore(header, { recovery: 'strict', validation: 'current' })
  for (const row of rows) reader.decodeRow(row)
  const artifact = reader.finish()
  const restored = Session.create(session.id, artifact.events)
  assert.deepEqual(restored.deriveMessages(), session.deriveMessages()); assert.deepEqual(restored.deriveMessages().slice(-6), original.slice(-6))
  if (codec.currentVersion === 4) {
    const last = session.eventAt(reply.sourceEventSeq)
    assert.throws(() => codec.encodeCurrentEvent({ ...last, data: { ...last.data, source: { ...last.data.source, kind: 'plugin', plugin: '@local/xingchiapi-responses-cleanup' } } }), /producer-owned source kind/)
  }
  console.log(`DSH JSONL v${codec.currentVersion} native encode → disk → strict restore:`, reply.text)
} finally {
  await unlink(file).catch((e) => { if (e.code !== 'ENOENT') throw e }); await rmdir(dirname(file))
}
