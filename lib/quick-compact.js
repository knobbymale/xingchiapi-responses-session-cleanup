import { randomUUID } from 'node:crypto'
import { resolveSettings, selectedProviders } from './config.js'
import { digest, readHistory } from './wire.js'
import { localDigest } from './local-summary.js'

const owner = '@local/xingchiapi-responses-cleanup'
// The v4 codec rejects {kind:'plugin', plugin:...}, even though Session.append
// accepts it. Use the exact producer kind the official v3→v4 migration assigns.
const sourceKind = `plugin:${owner}`
const receipts = new WeakMap()
const ok = (text) => ({ kind: 'success', text })
const fail = (text) => ({ kind: 'error', text })
export function isQuickCheckpoint(m) {
  return m?.role === 'user' && (m.source?.kind === sourceKind || (m.source?.kind === 'plugin' && m.source.plugin === owner)) && m.source.quickCompact === 1 && typeof m.id === 'string' && !!m.id
}

export function checkpointGeneration(messages) {
  const notes = messages?.filter(isQuickCheckpoint)
  if (!notes?.length) return
  const newest = notes.reduce((a, b) => a.source.quickSeq > b.source.quickSeq ? a : b)
  return { id: digest(notes.map((m) => m.id)), parent: newest.source.parentGeneration }
}

// One row per native surface node. Carry only visible message text and pairing
// identities into the planner. Unknown / multimodal blocks are fold barriers.
function row(m) {
  const blocks = Array.isArray(m?.content) ? m.content : []
  const opaque = [{ type: 'protected' }]
  if (!m || !['user', 'assistant', 'tool'].includes(m.role) || ['instructions', 'catalog'].includes(m.source?.form)) return { role: 'user', content: opaque }
  const supported = Array.isArray(m.content) && blocks.every((b) => b?.type === 'text' || (m.role === 'assistant' && ['tool-call', 'reasoning'].includes(b?.type)))
  const content = !supported ? opaque : m.role === 'tool' ? '' : blocks.filter((b) => b.type === 'text').map((b) => ({ type: 'text', text: b.text }))
  if (m.role === 'tool') return { role: 'tool', content, tool_call_id: m.toolCallId }
  const calls = blocks.filter((b) => b?.type === 'tool-call').map((b) => ({ id: b.id, function: { name: b.name } }))
  return { role: m.role, content, ...(calls.length && { tool_calls: calls }) }
}

function recall(m) {
  const text = m.content?.length === 1 && m.content[0].text
  const meta = m.source.recall
  if (typeof text !== 'string' || digest(text) !== m.source.textHash || !Array.isArray(meta?.spans) || meta.spans.length > 64 || !Array.isArray(meta.tools) || meta.tools.length > 6) throw Error('已有快捷摘要与记录不一致，未覆盖。')
  const rows = meta.spans.map(([role, start, end]) => {
    if (!['user', 'assistant'].includes(role) || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) throw Error('已有快捷摘要的摘录索引无效。')
    return { role, content: text.slice(start, end) }
  })
  return rows.concat(meta.tools.map((name) => ({ type: 'function_call', name })))
}

function assertClosed(session) {
  const seen = new Set()
  for (let i = session.seq - 1; i >= 0 && seen.size < 2; i--) {
    const { type } = session.eventAt(i)
    if (type === 'session/end-seed') break
    for (const kind of ['turn', 'compaction']) {
      if (seen.has(kind)) continue
      if (type === kind + '/start') throw Error('会话还有未结束的运行或压缩，请等待会话空闲。')
      if (type === kind + '/end') seen.add(kind)
    }
  }
}

// Partition the whole surface into atomic units, not just a prefix: an old
// attachment need not prevent compacting a later 100-step text/tool run.
function regions(rows, messages, keep) {
  const history = readHistory({ messages: rows }, 'chat-completions')
  const ends = rows.map((_, i) => i)
  for (const { start, end } of history.reasoningGroups) ends[start] = Math.max(ends[start], end)
  for (const { calls, results } of history.groups.values()) ends[calls[0]] = Math.max(ends[calls[0]], results[0])
  const latestTask = messages.findLastIndex((m) => m?.role === 'user' && m.source?.kind === 'user')
  const runs = []; let run
  for (let start = 0; start < rows.length;) {
    let end = ends[start], pinned = false, turns = 0
    for (let i = start; i <= end; i++) {
      end = Math.max(end, ends[i]); turns += Number(messages[i]?.role === 'assistant')
      if (i === latestTask || i >= rows.length - keep || rows[i].content?.[0]?.type === 'protected') pinned = true
    }
    if (pinned) run = undefined
    else {
      if (!run) { run = { start, end, turns: 0 }; runs.push(run) }
      run.end = end; run.turns += turns
    }
    start = end + 1
  }
  return runs.filter((r) => r.turns > 0 || r.end > r.start)
}

function plan(session, settings, meter) {
  const nodes = [...session.surface.nodes]
  if (!nodes.length) return
  const messages = nodes.map((seq) => session.deriveEventMessage(session.eventAt(seq)))
  const rows = messages.map(row), runs = regions(rows, messages, settings.preserveRecentMessages)
  if (!runs.length) return
  const prices = meter.measure(session).nodes
  if (prices.length !== nodes.length || nodes.some((seq, i) => seq !== prices[i].seq)) throw Error('历史在检查期间发生变化，请重试。')
  for (const r of runs) r.tokens = prices.slice(r.start, r.end + 1).reduce((n, item) => n + item.tokens, 0)
  const turns = messages.filter((m) => m?.role === 'assistant').length
  const parentGeneration = checkpointGeneration(messages)?.id ?? null
  for (const r of runs.sort((a, b) => b.turns - a.turns || b.tokens - a.tokens)) {
    const covered = nodes.slice(r.start, r.end + 1), material = []
    for (let i = r.start; i <= r.end; i++) {
      if (isQuickCheckpoint(messages[i])) material.push(...recall(messages[i]))
      else material.push(rows[i])
    }
    const id = randomUUID()
    for (let budget = Math.min(4096, settings.summaryMaxTokens); ; budget = Math.max(128, Math.floor(budget / 2))) {
      let summary
      try { summary = localDigest(material, material.length, null, budget) }
      catch (e) { if (e.code === 'NOTHING_EXTRACTABLE') break; throw e }
      const message = { id, role: 'user', content: [{ type: 'text', text: summary.draft }], source: { kind: sourceKind, quickCompact: 1, quickSeq: session.seq, parentGeneration, recall: summary.recall, textHash: digest(summary.draft) } }
      const after = meter.estimateMessage(message)
      if (Number.isFinite(after) && after >= 0 && Number.isFinite(r.tokens) && after < r.tokens) return { message, covered, turns, remaining: turns - r.turns, before: r.tokens, after }
      if (budget <= 128) break
    }
  }
}

// Reconcile a lost acknowledgement on hot reload, including 2.4.0 notes.
// DSH's commands service records successful results with their sourceEventSeq.
function pendingReceipt(session) {
  const known = receipts.get(session)
  if (known) return known.confirmed ? undefined : known
  let seq = -1
  for (const n of session.surface.nodes) {
    const e = session.eventAt(n)
    if (n > seq && e.type === 'user/message' && isQuickCheckpoint(e.data)) seq = n
  }
  if (seq < 0) return
  for (let i = seq + 1; i < session.seq; i++) {
    const e = session.eventAt(i)
    if (e.type === 'command/done' && e.data.kind === 'success' && e.data.sourceEventSeq === seq) {
      receipts.set(session, { seq, confirmed: true }); return
    }
  }
  return { seq }
}

function saveFailure(error, pending) {
  // Surface actionable diagnostics without echoing event contents, tokens or paths.
  const causes = [], queue = [error]
  while (queue.length && causes.length < 8) {
    const e = queue.shift(); if (!e || causes.includes(e)) continue
    causes.push(e); queue.push(e.cause, ...(Array.isArray(e.errors) ? e.errors.slice(0, 8) : []))
  }
  if (causes.some((e) => String(e.message ?? e).includes('format v4 message requires a producer-owned source kind'))) {
    return fail('[QC_V4_SOURCE] DSH v4 拒绝队列中的旧格式消息。原会话尚未确认保存；不要关闭或反复压缩。请用 /quick-compact handoff 生成交接文本，复制到新会话。')
  }
  const codes = { ENOSPC: '磁盘空间不足', EDQUOT: '磁盘配额已满', EACCES: '存储访问被拒绝', EPERM: '存储操作无权限', EROFS: '存储为只读', EBUSY: '存储正被占用', EIO: '存储 I/O 错误', NO_WRITER: '未获得持久化监听器确认', NO_FLUSH: '宿主未提供保存接口' }
  const code = causes.map((e) => e.code).find((c) => Object.hasOwn(codes, c))
  const detail = code ? `${codes[code]} (${code})` : causes.some((e) => /not live in this store/.test(e.message)) ? '当前会话未连接到此存储实例' : '请查看 DSH 宿主的 session-persistence 错误日志'
  return fail(`${pending ? '[QC_SAVE_PENDING] 摘要已应用但保存失败' : '[QC_SAVE_BLOCKED] 保存检查未通过，本次未修改会话'}：${detail}。保持会话打开；/quick-compact save 只重试保存，不再压缩。`)
}

async function confirmSave(ctx, session) {
  if (typeof ctx.sessions?.flush !== 'function') throw Object.assign(Error(), { code: 'NO_FLUSH' })
  if (await ctx.sessions.flush(session) !== true) throw Object.assign(Error(), { code: 'NO_WRITER' })
}

function handoff(session, settings) {
  const items = []
  for (const seq of session.surface.nodes) {
    const m = session.deriveEventMessage(session.eventAt(seq))
    if (isQuickCheckpoint(m)) {
      // Recovery must work even if optional recall offsets are no longer valid.
      try { items.push(...recall(m)); continue } catch { /* use visible text only */ }
    }
    if (!['assistant', 'user'].includes(m?.role) || ['instructions', 'catalog'].includes(m.source?.form)) continue
    // Unlike fold planning, an image beside a caption need not hide the caption.
    const blocks = Array.isArray(m.content) ? m.content : []
    items.push({ role: m.role, content: blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string') })
    if (m.role === 'assistant') for (const b of blocks) if (b?.type === 'tool-call') items.push({ type: 'function_call', name: b.name })
  }
  const { draft } = localDigest(items, items.length, null, settings.summaryMaxTokens)
  return ok(`[QC_HANDOFF] 请复制下方交接文本到本地或新会话，并另外复制未发送的草稿和待继续的目标。这是可见历史的摘录，不是完整备份，也不表示原会话已保存。\n\n${draft}`)
}

export function quickCommand(ctx, config) {
  return { name: 'quick-compact', definitionId: owner + '/quick-compact', description: '快捷压缩；save 仅保存，handoff 生成可复制的本地交接文本', async handler({ agent, rawInput, signal }) {
    const mode = rawInput.trim()
    if (!['', 'save', 'handoff'].includes(mode)) return fail('用法：/quick-compact [save|handoff]')
    try {
      return await agent.runMaintenance(async (maintenanceSignal) => {
        const abort = AbortSignal.any([signal, maintenanceSignal]); abort.throwIfAborted()
        const session = agent.session
        const provider = session.requestHeader()?.config?.provider ?? agent.options?.provider
        if (config.enabled === false || !selectedProviders(config).includes(provider)) return fail('请先在插件设置中勾选此会话的提供商，再快捷压缩。')
        if (mode === 'handoff') return handoff(session, resolveSettings(config))
        const pending = pendingReceipt(session)
        if (!pending && mode !== 'save') assertClosed(session)
        try { await confirmSave(ctx, session) } catch (error) { return saveFailure(error, !!pending) }
        if (pending || mode === 'save') {
          if (pending) receipts.set(session, { seq: pending.seq, confirmed: true })
          return { ...ok('[QC_SAVED] DSH 已确认保存当前会话；本次未再次压缩。'), ...(pending && { sourceEventSeq: pending.seq }) }
        }
        abort.throwIfAborted()
        assertClosed(session)
        const pick = plan(session, resolveSettings(config), ctx.tokenMeter)
        if (!pick) return ok('没有可安全缩小的旧历史；未修改会话。')
        abort.throwIfAborted()
        // No yield between planning and this single append. The original events
        // remain in the log; only their projection into the next prompt changes.
        const { covered, message } = pick
        const replacement = session.append('user/message', message, { surfaceOp: { op: 'replace', startSeq: covered[0], endSeq: covered.at(-1) }, sourceEventSeqs: covered })
        receipts.set(session, { seq: replacement.seq, confirmed: false })
        try { await confirmSave(ctx, session) } catch (error) { return saveFailure(error, true) }
        receipts.set(session, { seq: replacement.seq, confirmed: true })
        return { ...ok(`已本地压缩：历史模型回复 ${pick.turns} → ${pick.remaining} 轮，所选片段约 ${pick.before} → ${pick.after} tokens。${pick.remaining >= 100 ? '保留历史仍有至少 100 轮，请再次快捷压缩；无法再缩小时需要新会话交接。' : '可继续发送任务。'}`), sourceEventSeq: replacement.seq }
      })
    } catch (error) { return fail(`快捷压缩未完成：${error?.message || error}`) }
  } }
}
