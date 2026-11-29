import { createCore, createInitialState, defaultConfig, assignRefs, refForRaw, prune } from '../dist/kernel.js'
import { resolveSettings, matchChannel, selectedProviders } from './config.js'
import { FileStateStore } from './state.js'
import { generateSummary } from './summary.js'
import { localDigest } from './local-summary.js'
import { isSessionTurnLimit, observeResponse } from './response.js'
import { cleanHeaders, compressionCutoff, contextError, digest, identifySession, readHistory, replayFold, summaryItem, toCoreMessages, writeHistory } from './wire.js'

export function applyKernelSummary(items, api, summary, maxChars) {
  const messages = toCoreMessages(items, api)
  const state = createInitialState()
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map
  const config = defaultConfig(200000, {
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    compress: { minCompressRange: 0, minSummaryLength: 1, maxSummaryLength: maxChars },
  })
  const applied = createCore().applyCompression({
    messages, state, config, protectedMessageIds: new Set(),
    ranges: [{ startRef: refForRaw(state.messageRefs, messages[0].id), endRef: refForRaw(state.messageRefs, messages.at(-1).id), summary, summaryMaxChars: maxChars, topic: 'Continuation summary' }],
  })
  if (applied.result.blocksCreated !== 1 || applied.result.errors.length) {
    throw contextError('KERNEL_REJECTED', `Kernel refused the compression: ${applied.result.errors.join('; ') || 'no block created'}`)
  }
  const covered = new Set(applied.state.blocks.filter((block) => block.active).flatMap((block) => block.effectiveMessageIds))
  const summaries = prune(messages, applied.state, { headSummaryAnchors: true }).filter((message) => message.id.startsWith('acp_summary_'))
  // prune preserves its first-user cache anchor; this host renders from verified coverage instead.
  if (messages.some((message) => !covered.has(message.id)) || summaries.length !== 1 || !summaries[0].text) {
    throw contextError('KERNEL_COVERAGE', 'Kernel did not cover the entire selected prefix; compacted request was not sent.')
  }
  return summaries[0].text
}

export function createContextFetch(originalFetch, config = {}, logger = {}, currentProvider = () => undefined, currentCheckpoint = () => undefined) {
  if (typeof originalFetch !== 'function') throw new Error('A native fetch implementation is required')
  const settings = resolveSettings(config)
  const store = new FileStateStore(settings.stateDirectory)
  return async function contextFetch(input, init) {
    const provider = currentProvider()
    if (!settings.enabled || !provider || !selectedProviders(config).includes(provider)) return originalFetch(input, init)
    const rawUrl = input instanceof Request ? input.url : String(input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const channel = matchChannel(settings.channels, rawUrl, method)
    if (!channel) return originalFetch(input, init)
    const request = new Request(input, init)
    let body
    try { body = JSON.parse(await request.clone().text()) } catch { throw contextError('INVALID_JSON', `Channel ${channel.id} requires a JSON request body; request was not sent.`) }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw contextError('INVALID_JSON', 'Expected a JSON object.')
    const legacyKey = identifySession(channel, request.headers, body)
    // Only DSH message provenance (never HTTP headers or user text) can start
    // a new surface generation. Leave the old fold intact for old/forked views.
    const checkpoint = currentCheckpoint()
    const stateKey = (generation) => digest(generation ? [legacyKey, provider, generation] : [legacyKey, provider])
    const key = stateKey(checkpoint?.id)
    await store.rejectLegacyState(legacyKey)
    const release = await store.acquire(key, request.signal)
    let state
    let settled = false
    const finish = async (success) => {
      if (settled) return
      settled = true
      let preserve = false
      try {
        if (success) {
          state.completedSteps++
          state.totalCompleted++
          state.updatedAt = new Date().toISOString()
          try { await store.save(key, state) } catch (error) {
            preserve = true
            throw contextError('COMPLETION_SAVE_FAILED', `The model completed, but its count could not be saved (${error.code ?? 'I/O error'}). The session lock was retained to prevent replay with stale counts; recover the state before retrying.`)
          }
          logger.info?.(`channel=${channel.id} completed=${state.completedSteps}/${settings.compressEvery} total=${state.totalCompleted} compressions=${state.compressions}`)
        }
      } finally { await release({ preserve }) }
    }
    try {
      state = await store.load(key)
      const history = readHistory(body, channel.api)
      if (checkpoint && !state.fold && state.totalCompleted === 0) {
        // A middle-span quick compact can leave a previously folded wire prefix
        // wholly intact. Keep that fold; do not leak its originals on generation change.
        for (const generation of new Set([checkpoint.parent ?? null, null])) {
          const prior = (await store.load(stateKey(generation))).fold
          if (prior && prior.covered.length <= history.ordinary.length && prior.covered.every((hash, i) => digest(history.ordinary[i]) === hash)) {
            state = { ...state, fold: prior, compressions: 1, zeroStepCompressions: 1 }
            await store.save(key, state)
            break
          }
        }
      }
      let replay = replayFold(history, state.fold)
      // Each kernel group is one visible assistant burst, including tool-only
      // steps. The saved summary is a user item, not another model reply.
      const atTurnLimit = (covered) => channel.historyTurnLimit > 0
        && history.reasoningGroups.filter(({ start }) => start >= covered).length >= channel.historyTurnLimit
      async function fold(cutoff, reason) {
        const prefix = [
          ...(state.fold ? [summaryItem(state.fold.summary, channel.api)] : []),
          ...history.ordinary.slice(replay.covered, cutoff),
        ]
        const auto = settings.summaryMode === 'auto'
        let useLocal = settings.summaryMode === 'local' || (auto && (channel.historyTurnLimit > 0 || reason !== 'cycle' || !!state.fold?.local))
        let draft, local
        if (!useLocal) {
          try {
            draft = await generateSummary({ fetch: originalFetch, url: request.url, headers: request.headers, channel, body, items: prefix, settings, signal: request.signal, transport: init })
          } catch (error) {
            if (!auto || error.code !== 'SUMMARY_SESSION_LIMIT') throw error
            // Even a late chunk rejection must discard the partial draft.
            useLocal = true
          }
        }
        request.signal.throwIfAborted()
        if (useLocal) ({ draft, local } = localDigest(history.ordinary, cutoff, state.fold, settings.summaryMaxTokens))
        const summary = applyKernelSummary(prefix, channel.api, draft, settings.summaryMaxTokens * 16)
        state = {
          ...state, completedSteps: 0, compressions: state.compressions + 1,
          ...(state.completedSteps === 0 && { zeroStepCompressions: (state.zeroStepCompressions ?? 0) + 1 }),
          fold: { summary, covered: history.ordinary.slice(0, cutoff).map((item) => digest(item)), ...(local && { local }), ...(reason !== 'cycle' && { turnLimit: true }) },
          updatedAt: new Date().toISOString(),
        }
        await store.save(key, state)
        logger.info?.(`channel=${channel.id} compressed method=${local ? 'local' : 'model'} reason=${reason} coveredItems=${cutoff} cycle=0/${settings.compressEvery}`)
        replay = replayFold(history, state.fold)
      }
      function send() {
        const headers = cleanHeaders(request.headers, channel)
        // Don't bind the compacted payload to a cached rejection for the old
        // payload. Keep the replacement stable on caller retries / reload.
        if (checkpoint || state.fold?.turnLimit) for (const name of ['idempotency-key', 'x-idempotency-key']) {
          if (headers.has(name)) headers.set(name, digest([headers.get(name), key, replay.covered, state.fold?.summary ?? null]))
        }
        return originalFetch(request, {
          ...init, method: 'POST', headers, signal: request.signal, redirect: 'error',
          body: JSON.stringify(writeHistory(body, history, replay.items, channel)),
        })
      }
      const historyDue = settings.autoCompress && atTurnLimit(replay.covered)
      const due = historyDue || (settings.autoCompress && state.completedSteps >= settings.compressEvery)
      if (due) {
        const cutoff = compressionCutoff(history, settings.preserveRecentMessages)
        if (cutoff <= replay.covered || atTurnLimit(cutoff)) {
          throw contextError('NOTHING_FOLDABLE', 'No safe prefix can satisfy the compression boundary. Reduce preserveRecentMessages or explicitly compact into a new session; ordinary request was not sent.')
        }
        await fold(cutoff, historyDue ? 'history-turn-limit' : 'cycle')
      }
      let response = await send()
      if (settings.autoCompress && !due && await isSessionTurnLimit(response)) {
        const cutoff = compressionCutoff(history, settings.preserveRecentMessages)
        if (cutoff > replay.covered) {
          await response.body.cancel()
          await fold(cutoff, 'upstream-turn-limit')
          response = await send()
        }
      }
      return await observeResponse(response, channel.api, finish, request.signal, body.n)
    } catch (error) {
      await finish(false)
      throw error
    }
  }
}
