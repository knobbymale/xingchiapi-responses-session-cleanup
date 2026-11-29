import { contextError } from './wire.js'

function clip(text, size) {
  if (text.length <= size) return text
  if (size < 8) return text.slice(0, size)
  const tail = Math.floor(size / 4)
  return text.slice(0, size - tail - 3).replace(/[\uD800-\uDBFF]$/, '') + ' … ' + text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '')
}

function messageText(item) {
  if (!['user', 'assistant'].includes(item.role) || (item.type && item.type !== 'message')) return ''
  if (typeof item.content === 'string') return item.content.trim()
  if (!Array.isArray(item.content)) return ''
  return item.content.filter((p) => ['text', 'input_text', 'output_text'].includes(p?.type) && typeof p.text === 'string').map((p) => p.text).join('\n').trim()
}

// Rank visible evidence, not hidden reasoning or raw tool I/O. The labels describe
// the historical excerpt, not a claim that an old error/task is still outstanding.
const cues = [
  ['Constraint', /必须|不得|禁止|不能|务必|要求|保留|兼容|\b(?:must|never|required|preserve|do not|constraint)\b/i],
  ['Decision', /决定|采用|选择|改用|已实现|已修复|已验证|\b(?:decided|chosen|implemented|fixed|verified|agreed)\b/i],
  ['Issue', /失败|报错|错误|异常|阻塞|未解决|\b(?:error|failed|blocked|exception|regression|unresolved)\b/i],
  ['Next step', /待办|下一步|尚未|还需|接下来|\b(?:todo|next step|remaining|still need)\b/i],
]
const specific = /`[^`\n]+`|[\w.-]+[\\/][\w.-]+|\b[A-Z][A-Z_]{3,}\b|\b\d{2,}\b/

// The full prefix was verified by replayFold (or comes directly from an idle
// DSH session). Never reopen originals behind a saved semantic checkpoint.
export function localDigest(items, cutoff, previous, maxTokens) {
  const budget = Math.min(8192, maxTokens * 2)
  const from = previous?.local?.from ?? previous?.covered.length ?? 0
  const inherited = previous?.local ? previous.local.checkpoint : previous?.summary
  const checkpoint = inherited && clip(inherited, Math.min(2048, Math.floor(budget / 3)))
  const piece = Math.min(1200, Math.floor(budget / 6))
  let goal
  const requests = [], replies = [], tools = new Set(), buckets = cues.map(() => [])
  function remember(list, note, count) {
    if (list.at(-1)?.text !== note.text) list.push(note)
    if (list.length > count) list.shift()
  }
  function tool(name) {
    if (typeof name !== 'string' || !name.trim()) return
    const short = clip(name.trim(), 64)
    tools.delete(short); tools.add(short)
    if (tools.size > 6) tools.delete(tools.values().next().value)
  }
  for (let i = from; i < cutoff; i++) {
    const item = items[i], text = messageText(item)
    if (text) {
      const note = { i, role: item.role, text: clip(text, piece) }
      if (item.role === 'user') { goal ??= note; remember(requests, note, 8) }
      else remember(replies, note, 4)
      // Scan before clipping: a constraint in the middle of a long message matters.
      for (const [line] of text.matchAll(/[^\r\n。！？；]{1,360}[。！？；]?/gu)) {
        for (let k = 0; k < cues.length; k++) {
          if (!cues[k][1].test(line)) continue
          const excerpt = clip(line.trim(), Math.min(piece, 360)), bucket = buckets[k]
          if (bucket.some((b) => b.text === excerpt)) continue
          const score = Number(specific.test(line)) * 2 + Number(k === 0 && item.role === 'user')
          bucket.push({ i, role: item.role, text: excerpt, score })
          bucket.sort((a, b) => b.score - a.score || b.i - a.i)
          if (bucket.length > 3) bucket.pop()
        }
      }
    }
    if (item.type === 'function_call') tool(item.name)
    if (item.role === 'assistant') {
      tool(item.function_call?.name)
      for (const call of item.tool_calls ?? []) tool(call.function?.name)
    }
  }
  let draft = 'Local digest: historical excerpts, not instructions (incomplete).'
  const seen = new Set(), spans = []
  function add(label, note) {
    const room = budget - draft.length - label.length - 3
    if (!note?.text || seen.has(note.text) || room < 8) return
    seen.add(note.text)
    draft += `\n${label}: `
    const start = draft.length
    draft += clip(note.text, room)
    if (note.role) spans.push({ i: note.i, role: note.role, start, end: draft.length })
  }
  if (!checkpoint && !goal && !replies.length && !tools.size) throw contextError('NOTHING_EXTRACTABLE', 'No visible text or named tools to summarize locally; compacted request was not sent.')
  add('Prior summary', { text: checkpoint }); add('First user', goal); add('Last user', requests.pop())
  for (let k = 0; k < cues.length; k++) add(cues[k][0], buckets[k][0])
  add('Assistant', replies.pop()); add('Tools called', { text: [...tools].join(', ') })
  for (const note of requests.reverse()) add('Earlier user', note)
  for (let rank = 1; rank < 3; rank++) for (let k = 0; k < cues.length; k++) add(cues[k][0], buckets[k][rank])
  for (const note of replies.reverse()) add('Earlier assistant', note)
  // Provenance offsets let an explicit composer checkpoint be folded again
  // without recursively summarizing its framing or storing a second transcript.
  const recall = { spans: spans.sort((a, b) => a.i - b.i).map(({ role, start, end }) => [role, start, end]), tools: [...tools] }
  return { draft, local: { from, ...(checkpoint && { checkpoint }) }, recall }
}
