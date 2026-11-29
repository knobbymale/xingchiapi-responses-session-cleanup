const successfulReasons = new Set(['stop', 'tool_calls', 'function_call'])
const maxErrorBytes = 64 * 1024

export async function readErrorCode(response) {
  if (!response.body || response.bodyUsed || response.body.locked) return
  if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) return
  // Inspect a bounded clone so unrelated 400s remain readable and a large
  // (possibly chunked) proxy error is not buffered in full on both branches.
  if (Number(response.headers.get('content-length')) > maxErrorBytes) return
  const reader = response.clone().body.getReader()
  const decoder = new TextDecoder()
  let text = '', size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if ((size += value.byteLength) > maxErrorBytes) {
        // Tee cancellation can wait for the original branch's consumer.
        void reader.cancel().catch(() => {})
        return
      }
      text += decoder.decode(value, { stream: true })
    }
    const data = JSON.parse(text + decoder.decode())
    return data?.error?.code ?? data?.code
  } catch { return undefined } finally { reader.releaseLock() }
}

export async function isSessionTurnLimit(response) {
  return response.status === 400 && await readErrorCode(response) === 'session_turn_limit_exceeded'
}

function coversRequestedChoices(indexes, n) {
  const seen = new Set(indexes)
  return seen.size === n && [...seen].every((index) => Number.isInteger(index) && index >= 0 && index < n)
}

function jsonCompleted(data, api, n) {
  if (!data || data.error) return false
  if (api === 'responses') return data.status === 'completed'
  return Array.isArray(data.choices) && data.choices.length > 0
    && data.choices.every((choice) => successfulReasons.has(choice?.finish_reason))
    && (n == null || (data.choices.length === n && coversRequestedChoices(data.choices.map((choice) => choice.index), n)))
}

export function createSseObserver(api, n) {
  const decoder = new TextDecoder()
  const choices = new Map()
  let buffer = '', event = '', data = []
  let skippingLf = false, completed = false, failed = false
  const chatFinished = () => choices.size > 0 && [...choices.values()].every(Boolean) && (n == null || coversRequestedChoices(choices.keys(), n))
  const record = () => {
    const payload = data.join('\n')
    const done = payload.trim() === '[DONE]'
    let parsed
    if (payload && !done) {
      try { parsed = JSON.parse(payload) } catch { failed = true }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) failed = true
    }
    const type = event || parsed?.type
    if (api === 'responses') {
      if (['response.failed', 'response.incomplete', 'error'].includes(type) || parsed?.error) failed = true
      if (parsed && type === 'response.completed' && parsed.response?.status === 'completed') completed = true
    } else {
      if (parsed?.error || type === 'error') failed = true
      if (parsed?.choices !== undefined && !Array.isArray(parsed.choices)) failed = true
      for (const choice of Array.isArray(parsed?.choices) ? parsed.choices : []) {
        if (!choice || !Number.isInteger(choice.index) || choice.index < 0) { failed = true; continue }
        if (choice.finish_reason != null && !successfulReasons.has(choice.finish_reason)) failed = true
        choices.set(choice.index, choice.finish_reason != null)
      }
      if (done) {
        if (chatFinished()) completed = true
        else failed = true
      } else if (completed && payload) failed = true
    }
    event = ''; data = []
  }
  const processLine = (line) => {
    if (!line) record()
    else if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    buffer = ''
  }
  const accept = (text) => {
    for (const ch of text) {
      if (skippingLf) {
        skippingLf = false
        if (ch === '\n') continue
      }
      if (ch === '\r' || ch === '\n') {
        processLine(buffer)
        if (ch === '\r') skippingLf = true
      } else buffer += ch
    }
  }
  return {
    push(bytes) { accept(decoder.decode(bytes, { stream: true })); return false },
    end() {
      accept(decoder.decode())
      if (buffer.length || event || data.length) failed = true
      return completed && !failed && (api === 'responses' || chatFinished())
    },
  }
}

export async function observeResponse(response, api, finish, signal, n) {
  if (!response.ok || !response.body) { await finish(false); return response }
  const type = response.headers.get('content-type') ?? ''
  if (!type.toLowerCase().includes('text/event-stream')) {
    let success = false
    try { success = jsonCompleted(await response.clone().json(), api, n) && !signal?.aborted } catch {}
    await finish(success)
    return response
  }
  const reader = response.body.getReader()
  const observer = createSseObserver(api, n)
  let settlement, streamController
  function settle(success) {
    if (!settlement) {
      signal?.removeEventListener('abort', onAbort)
      settlement = Promise.resolve().then(() => finish(success))
    }
    return settlement
  }
  function cancel(reason) {
    // Claim cancellation before cancelling the source: an outstanding read then
    // resolves with done=true, which is not a normal upstream EOF.
    return Promise.all([settle(false), reader.cancel(reason)])
  }
  const onAbort = () => {
    streamController.error(signal.reason)
    void cancel(signal.reason).catch(() => {})
  }
  const body = new ReadableStream({
    start(controller) { streamController = controller },
    async pull(controller) {
      try {
        const next = await reader.read()
        if (settlement) return
        if (next.done) {
          await settle(observer.end() && !signal?.aborted)
          controller.close()
        } else {
          observer.push(next.value)
          controller.enqueue(next.value)
        }
      } catch (error) {
        try { await settle(false) } finally { controller.error(error) }
      }
    },
    cancel,
  }, { highWaterMark: 0 })
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  for (const key of ['url', 'redirected', 'type']) Object.defineProperty(wrapped, key, { value: response[key] })
  return wrapped
}
