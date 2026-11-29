import { createHash } from 'node:crypto'
import { computeTurnGroups } from '../dist/kernel.js'

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}
export function digest(value) { return createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex') }
export function contextError(code, message) {
  const error = new Error(`[generic-context:${code}] ${message}`)
  error.code = code
  return error
}

export const SESSION_HEADERS = ['x-acp-session', 'session_id', 'session-id', 'x-session-id']
export const CLEAN_HEADERS = [...SESSION_HEADERS, 'x-client-request-id', 'x-session-affinity']

export function identifySession(channel, headers, body) {
  const candidates = channel.sessionHeader ? [channel.sessionHeader] : SESSION_HEADERS
  const id = candidates.map((key) => headers.get(key)?.trim()).find(Boolean)
    ?? body.metadata?.session_id ?? body.metadata?.conversation_id
  if (typeof id !== 'string' || !id.trim() || id.length > 4096) {
    throw contextError('SESSION_ID_REQUIRED', `Channel ${channel.id} needs a stable session header. Configure sessionHeader; a request ID is not a session ID.`)
  }
  return digest([channel.id, channel.endpoint, channel.api, id])
}

export function cleanHeaders(headers, channel) {
  const result = new Headers(headers)
  result.delete('content-length')
  if (channel.clearSessionIdentifiers) {
    for (const name of CLEAN_HEADERS) result.delete(name)
    if (channel.sessionHeader) result.delete(channel.sessionHeader)
  }
  return result
}

function toolParts(item, api) {
  if (api === 'responses') {
    if (['function_call', 'custom_tool_call', 'computer_call'].includes(item.type) || item.type?.endsWith('_call') && item.call_id !== undefined) return { calls: [item.call_id], results: [] }
    if (item.type?.endsWith('_call_output')) return { calls: [], results: [item.call_id] }
    return { calls: [], results: [] }
  }
  return {
    calls: (item.tool_calls ?? []).map((call) => call.id),
    results: item.role === 'tool' ? [item.tool_call_id] : [],
  }
}

function projectedParts(items, api) {
  let pending
  const parts = items.map((item, index) => {
    const part = toolParts(item, api)
    if (api !== 'chat-completions') return part
    if (item.function_call) {
      if (pending || item.role !== 'assistant' || !item.function_call.name || part.calls.length) throw contextError('INVALID_TOOL_PAIR', 'Invalid legacy function call sequence.')
      pending = { name: item.function_call.name, id: `legacy-${index}` }
      part.calls.push(pending.id)
    }
    if (item.role === 'function') {
      if (!pending || item.name !== pending.name) throw contextError('INVALID_TOOL_PAIR', 'Legacy function output has no matching call.')
      part.results.push(pending.id)
      pending = undefined
    }
    return part
  })
  if (pending) throw contextError('INVALID_TOOL_PAIR', 'Legacy function call has no output.')
  return parts
}

function foldable(item, api) {
  const textOnly = (parts) => typeof parts === 'string' || parts == null || (Array.isArray(parts) && parts.every((part) => ['text', 'input_text', 'output_text'].includes(part?.type)))
  if (api === 'responses') {
    if (item.type === 'function_call' || item.type === 'reasoning') return true
    if (item.type === 'function_call_output') return textOnly(item.output)
    if (item.type && !['message'].includes(item.type)) return false
    return textOnly(item.content)
  }
  return textOnly(item.content) && !item.audio && !item.images
}

export function readHistory(body, api) {
  if (api === 'responses' && (body.previous_response_id || body.conversation)) {
    throw contextError('SERVER_HISTORY_UNSUPPORTED', 'Send full input history without previous_response_id/conversation; server-side history can reintroduce folded text.')
  }
  if (body.background === true) throw contextError('BACKGROUND_UNSUPPORTED', 'Background responses do not expose a completed model step to this adapter.')
  const input = api === 'responses' ? body.input : body.messages
  const items = typeof input === 'string' && api === 'responses' ? [{ role: 'user', content: input }] : input
  if (!Array.isArray(items) || items.length === 0 || items.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw contextError('INVALID_HISTORY', `Expected a full ${api === 'responses' ? 'input' : 'messages'} array.`)
  }
  const leading = []
  const ordinary = []
  let seenOrdinary = false
  for (const item of items) {
    if (['system', 'developer'].includes(item.role)) {
      if (seenOrdinary) throw contextError('MID_HISTORY_INSTRUCTIONS', 'System/developer messages must precede conversation history.')
      leading.push(item)
    } else {
      seenOrdinary = true
      ordinary.push(item)
    }
  }
  if (ordinary.length === 0) throw contextError('INVALID_HISTORY', 'No conversation history to track.')
  if (api === 'responses' && ordinary.some((item) => item.type === 'item_reference')) throw contextError('SERVER_HISTORY_UNSUPPORTED', 'Expand item_reference entries into full history before using compression.')
  const groups = new Map()
  const projected = projectedParts(ordinary, api)
  ordinary.forEach((item, index) => {
    const parts = projected[index]
    for (const [kind, ids] of Object.entries(parts)) for (const id of ids) {
      if (typeof id !== 'string' || !id) throw contextError('INVALID_TOOL_PAIR', 'A tool call/output has no call ID.')
      const group = groups.get(id) ?? { calls: [], results: [] }
      group[kind].push(index)
      groups.set(id, group)
    }
  })
  for (const group of groups.values()) {
    if (group.calls.length !== 1 || group.results.length !== 1 || group.calls[0] >= group.results[0]) {
      throw contextError('INVALID_TOOL_PAIR', 'Full history must contain exactly one call followed by its output for each tool ID.')
    }
  }
  const reasoningGroups = computeTurnGroups(toCoreMessages(ordinary, api)).map((ids) => {
    const indexes = ids.map((id) => Number(/^wire-(\d+)/.exec(id)[1]))
    return { start: Math.min(...indexes), end: Math.max(...indexes) }
  })
  return { leading, ordinary, groups, reasoningGroups, api }
}

export function compressionCutoff(history, keep) {
  let cutoff = Math.max(0, history.ordinary.length - keep)
  const barrier = history.ordinary.findIndex((item) => !foldable(item, history.api))
  if (barrier >= 0) cutoff = Math.min(cutoff, barrier)
  let previous
  do {
    previous = cutoff
    for (const group of history.groups.values()) {
      if (group.calls[0] < cutoff && group.results[0] >= cutoff) cutoff = group.calls[0]
    }
    for (const group of history.reasoningGroups ?? []) {
      if (group.start < cutoff && group.end >= cutoff) cutoff = group.start
    }
  } while (cutoff !== previous)
  return cutoff
}

export function replayFold(history, fold) {
  if (!fold) return { items: history.ordinary, covered: 0 }
  const hashes = history.ordinary.slice(0, fold.covered.length).map((item) => digest(item))
  if (hashes.length !== fold.covered.length || hashes.some((hash, index) => hash !== fold.covered[index])) {
    throw contextError('HISTORY_DIVERGED', 'The folded prefix differs from saved history. Use a new stable session ID for a fork, edited history, or native compaction; old text was not sent.')
  }
  return { items: [summaryItem(fold.summary, history.api), ...history.ordinary.slice(hashes.length)], covered: hashes.length }
}

export function summaryItem(text, api) {
  return api === 'responses'
    ? { role: 'user', content: [{ type: 'input_text', text }] }
    : { role: 'user', content: text }
}

export function writeHistory(body, history, items, channel) {
  const result = { ...body, [history.api === 'responses' ? 'input' : 'messages']: [...history.leading, ...items] }
  if (channel.clearSessionIdentifiers) {
    delete result.prompt_cache_key
    delete result.session_id
    delete result.conversation_id
    if (result.metadata && typeof result.metadata === 'object') {
      result.metadata = { ...result.metadata }
      delete result.metadata.session_id
      delete result.metadata.conversation_id
    }
  }
  return result
}

export function toCoreMessages(items, api) {
  const result = []
  const projected = projectedParts(items, api)
  items.forEach((item, index) => {
    const id = `wire-${index}`
    const text = canonical(item)
    if (api === 'chat-completions' && item.tool_calls?.length) {
      result.push({ id, role: 'assistant', contentType: 'text', text })
      item.tool_calls.forEach((call, i) => result.push({ id: `${id}#call${i}`, role: 'assistant', contentType: 'tool-call', toolCallId: call.id, toolName: call.function?.name, text: canonical(call) }))
    } else {
      const parts = projected[index]
      const isCall = parts.calls.length > 0
      const isResult = parts.results.length > 0
      const assistant = item.role === 'assistant' || api === 'responses' && item.type?.endsWith('_call')
      result.push({ id, role: isResult ? 'tool' : isCall || assistant ? 'assistant' : 'user', contentType: isCall ? 'tool-call' : isResult ? 'tool-result' : item.type === 'reasoning' ? 'reasoning' : 'text', text, ...(isCall || isResult ? { toolCallId: parts.calls[0] ?? parts.results[0], toolName: item.function_call?.name ?? item.name } : {}) })
    }
  })
  return result
}
