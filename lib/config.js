import Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'

const XINGCHIAPI_BASE = 'https://api.xingchiapi.com/v1'
export const DEFAULT_CHANNELS = [
  { id: 'xingchiapi', enabled: true, baseURL: XINGCHIAPI_BASE, api: 'responses', clearSessionIdentifiers: true },
  { id: 'openai', enabled: false, baseURL: 'https://api.openai.com/v1', api: 'responses', clearSessionIdentifiers: false },
  { id: 'deepseek', enabled: false, baseURL: 'https://api.deepseek.com/v1', api: 'chat-completions', clearSessionIdentifiers: false },
]

const Channel = Schema.object({
  id: Schema.string().required().description('渠道名称（唯一）。'),
  enabled: Schema.boolean().default(true).description('对此渠道启用压缩。未启用渠道原样透传。'),
  baseURL: Schema.string().required().description('完整 API 基址，精确匹配 origin 和路径，例如 https://example.com/v1。'),
  api: Schema.union(['responses', 'chat-completions']).default('responses').description('上游 API 协议。'),
  historyTurnLimit: Schema.natural().max(100000).description('发送前检查的历史模型回复轮数上限（含工具调用轮）。留空时 xingchiapi Responses 为 100，其他渠道不预检；0 关闭预检。'),
  clearSessionIdentifiers: Schema.boolean().default(false).description('删除出站会话标识和缓存键；可能降低缓存命中，仅对需要清理的渠道开启。'),
  sessionHeader: Schema.string().default('').description('可选：客户端传入的稳定会话头；留空自动识别 session_id / x-acp-session 等。不能使用请求级随机 ID。'),
  summaryTokenField: Schema.union(['auto', 'max_tokens', 'max_completion_tokens']).default('auto').description('Chat 摘要输出上限字段。auto 沿用原请求字段，否则使用 max_completion_tokens；旧兼容渠道可选 max_tokens。'),
})

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('启用通用渠道上下文压缩。'),
  selectedProviders: Schema.array(Schema.string()).default([]).volatile().description('指定提供商：按 DSH 路由 ID 精确匹配；不选则完全透传。'),
  channels: Schema.array(Channel).default(DEFAULT_CHANNELS).description('渠道列表：勾选启用渠道，也可以添加自定义兼容渠道商。'),
  autoCompress: Schema.boolean().default(true).description('按成功请求数压缩；历史达到渠道轮数上限或上游明确拒绝超限时也触发。'),
  compressEvery: Schema.natural().min(1).max(100000).default(95).description('每会话每周期成功模型请求数。默认 95；不是 user 消息条数。'),
  preserveRecentMessages: Schema.natural().min(1).max(1000).default(6).description('至少保留的最近历史项数量；工具调用/结果会整体保留。'),
  summaryMode: Schema.union(['auto', 'local', 'model']).default('auto').description('auto：有历史轮数上限或已触发轮数限制时在本地摘录，不额外请求模型；其他渠道通常用模型摘要。local：始终本地摘录；model：始终使用上游模型。'),
  summaryMaxTokens: Schema.natural().min(128).max(32768).default(4096).description('标准模型摘要的最大输出 token。摘要请求不计入步数。'),
  summaryTimeoutMs: Schema.natural().min(1000).max(600000).default(120000).description('每次摘要请求超时毫秒数。'),
  summaryChunkChars: Schema.natural().min(4000).max(500000).default(60000).description('摘要输入分块字符上限；过长历史分块后再合并。'),
  stateDirectory: Schema.string().default('').description('本地状态目录；留空使用用户目录下 .dsh/generic-responses-context。包含摘要和计数，请妥善保护。'),
})

// DSH settings expose volatile fields as live references; raw YAML/tests use arrays.
export function selectedProviders(config) {
  const field = config.selectedProviders
  const ids = typeof field?.get === 'function' ? field.get() : field ?? []
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim())) throw new Error('selectedProviders must contain nonempty DSH provider IDs')
  return ids
}

function integer(value, fallback, min, max, key) {
  const result = value === undefined ? fallback : value
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error(`Invalid ${key}: expected integer ${min}..${max}`)
  return result
}

export function resolveSettings(config = {}) {
  const summaryMode = config.summaryMode ?? 'auto'
  if (!['auto', 'local', 'model'].includes(summaryMode)) throw new Error('Invalid summaryMode: expected auto, local or model')
  const rows = config.channels ?? DEFAULT_CHANNELS
  if (!Array.isArray(rows)) throw new Error('channels must be an array')
  const ids = new Set()
  const endpoints = new Set()
  const channels = rows.map((row) => {
    if (!row || typeof row.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(row.id)) throw new Error('Channel id must be a unique alphanumeric name')
    if (ids.has(row.id)) throw new Error(`Duplicate channel id: ${row.id}`)
    ids.add(row.id)
    const base = new URL(row.baseURL)
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error(`Invalid baseURL for ${row.id}`)
    if (base.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) throw new Error(`Plain HTTP is only allowed for loopback channels: ${row.id}`)
    const api = row.api ?? 'responses'
    if (!['responses', 'chat-completions'].includes(api)) throw new Error(`Unsupported API: ${api}`)
    const path = base.pathname.replace(/\/+$/, '') + (api === 'responses' ? '/responses' : '/chat/completions')
    const endpoint = `${base.origin}${path}`
    if (endpoints.has(endpoint)) throw new Error(`Duplicate channel endpoint: ${endpoint}`)
    endpoints.add(endpoint)
    const sessionHeader = (row.sessionHeader ?? '').toLowerCase().trim()
    if (sessionHeader && (!/^[a-z0-9_-]+$/.test(sessionHeader) || /authorization|api[-_]?key|cookie|request[-_]?id/.test(sessionHeader))) throw new Error(`Unsafe or request-scoped sessionHeader for ${row.id}`)
    const summaryTokenField = row.summaryTokenField ?? 'auto'
    if (!['auto', 'max_tokens', 'max_completion_tokens'].includes(summaryTokenField)) throw new Error(`Unsupported summaryTokenField for ${row.id}`)
    const historyTurnLimit = integer(row.historyTurnLimit, endpoint === `${XINGCHIAPI_BASE}/responses` ? 100 : 0, 0, 100000, 'historyTurnLimit')
    return { id: row.id, enabled: row.enabled !== false, endpoint, api, sessionHeader, summaryTokenField, historyTurnLimit, clearSessionIdentifiers: row.clearSessionIdentifiers === true }
  })
  return {
    enabled: config.enabled !== false,
    channels,
    autoCompress: config.autoCompress !== false,
    summaryMode,
    compressEvery: integer(config.compressEvery, 95, 1, 100000, 'compressEvery'),
    preserveRecentMessages: integer(config.preserveRecentMessages, 6, 1, 1000, 'preserveRecentMessages'),
    summaryMaxTokens: integer(config.summaryMaxTokens, 4096, 128, 32768, 'summaryMaxTokens'),
    summaryTimeoutMs: integer(config.summaryTimeoutMs, 120000, 1000, 600000, 'summaryTimeoutMs'),
    summaryChunkChars: integer(config.summaryChunkChars, 60000, 4000, 500000, 'summaryChunkChars'),
    stateDirectory: config.stateDirectory || join(homedir(), '.dsh', 'generic-responses-context'),
  }
}

export function matchChannel(channels, rawUrl, method) {
  if (method?.toUpperCase() !== 'POST') return undefined
  let url
  try { url = new URL(rawUrl) } catch { return undefined }
  if (url.username || url.password) return undefined
  const endpoint = `${url.origin}${url.pathname}`
  return channels.find((channel) => channel.enabled && channel.endpoint === endpoint)
}
