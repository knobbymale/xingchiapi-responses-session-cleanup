# Changelog

## 2.4.1

- Fix quick checkpoints that DSH accepted into memory but its v4 JSONL writer refused to encode. Write the producer-owned source kind; still recognize 2.4.0 and migrated checkpoints.
- Check the host's positive flush acknowledgement before replacing history and again after the append. A retry of an unconfirmed checkpoint saves only; `/quick-compact save` explicitly retries persistence without folding. Report a blocked writer, I/O failure or retired v4 message source separately.
- For an already blocked queue, `/quick-compact handoff` prepares copyable excerpts of the live surface without a model request or a successful flush. It does not edit or repair the original log. The composer offers the corresponding recovery action.
- Verified synthetic 115-reply checkpoints with the installed v3 and v4 encoders, temporary JSONL files and strict native restoration; the v4 encoder rejects the old source in the regression smoke.

## 2.4.0

- Add **快捷压缩 / Quick compact** immediately beside the model picker, backed by the session-scoped `/quick-compact` command. It replaces a safe region of the idle DSH session with a local checkpoint, persists it before reporting success, and does not submit the draft, delete original events or call a model. The native `/compact` is unchanged.
- Give constraints, decisions, blockers and next steps a share of the local digest budget even when buried in the middle of long histories. Keep verbatim recent messages, tool groups, attachments and the most recent human request out of a manual fold. Report the visible model-turn reduction and the host's estimated size before/after.

## 2.3.0

- Use a local, bounded history digest for xingchiapi's default 95-step cycle and 100-turn recovery. Compression itself makes no model request on this route. `summaryMode: local` forces this on other routes; `model` retains semantic-only compression.
- In `auto`, an explicit session-limit error while generating a model summary on another route also selects local compression, without retrying failed chunks, committing partial output or changing ordinary success counts. Native DSH compaction and account quotas are unchanged.

## 2.2.0

- Add **一键更新 / Update plugin** to the plugin detail page. On click, compare the installed stable version to this project's GitHub `main` and ask the DSH plugin manager to install the verified commit when newer. Show progress, errors and restart requirements without changing provider settings or session state.

## 2.1.1

- Fix sending a task in a long-running xingchiapi conversation when the local success counter is still below 95. Check the history that will actually be sent for 100 visible model turns (including tool-only steps); previously folded turns do not count again. The optional per-channel `historyTurnLimit` can also be set on compatible endpoints.
- On an explicit HTTP 400 `session_turn_limit_exceeded` rejection from a selected channel, save a safe fold and retry the task at most once, even when no local success has been recorded. Unrelated errors and failed streams are not retried. `autoCompress: false` disables both triggers without discarding a saved fold.

## 2.1.0

- Add **Selected providers** to the bundle detail page. Check DSH provider display names to opt in; persist exact route IDs, with revision-checked live updates. Both provider and endpoint must match. The default (including upgrades) is **none**.
- No selected providers means no fetch wrapper. Unselected, unknown and auxiliary requests are passed through without parsing, sanitization, state access, counting or summary replay. Deselecting does not erase saved state.
- Scope provider identity to each DSH stream and each iterator operation, not a process-wide “current model”. Separate counts and folds even for providers sharing the same endpoint, model and session. Block ambiguous pre-2.1 state rather than attributing it to the wrong provider.

## 2.0.0

- Replace the v1 user-turn trim/digest with model-generated continuation summaries
  applied through a fixed vendored billion-context/acp-kernel source snapshot:
  commit `24ba3ad09e82bdeddbc44aaa65545681ef4213bf`, kernel `0.0.214`.
  Retain upstream license, provenance, and product-surface attribution notices.
- Support configurable OpenAI Responses and Chat Completions compatible channels:
  xingchiapi Responses enabled by default, optional OpenAI Responses and DeepSeek
  Chat Completions, and custom enabled compatible channels. Session-identifier
  cleanup is selected per channel rather than applied to every provider.
- Keep package name `@local/xingchiapi-responses-cleanup` and Cordis bundle ID
  `xingchiapi-responses-cleanup` unchanged. Runtime minimum is Node.js >=20.3
  because summary cancellation uses `AbortSignal.any`.
- Count successfully completed ordinary model requests, not user turns. The
  default 95-request cycle compresses before requests 96, 191, and so on on the
  all-success path. Streaming counts only at normal EOF after terminal success
  (`[DONE]` for Chat); failures, cancellation, incomplete streams, length,
  content-filter, unknown finish reasons, and summary requests do not advance
  the counter. Cancelling a pending read after a terminal frame is not EOF.
  When `n` Chat choices are requested, all must finish to count one request.
- Identify sessions from a configured stable `sessionHeader`, or automatically
  from `x-acp-session`, `session_id`, `session-id`, and `x-session-id`; fall back
  to body `metadata.session_id` or `metadata.conversation_id`. Request IDs are
  not session IDs. State identity excludes API credential digests, so credential
  rotation does not reset a fold; use distinct channel IDs or session IDs for
  separate tenants.
- Require full original history, preserve leading system/developer instructions,
  complete modern and legacy Chat tool groups, and Responses reasoning bursts;
  fail closed on invalid or divergent folded history, unsafe fold boundaries, or
  summary/state failures (including explicit refusal with text, a missing saved
  fold, or inconsistent counters). Exact endpoint matching does not normalize a trailing
  slash on the outgoing path.
- Allow per-channel Chat summary token selection (`auto`, `max_tokens`, or
  `max_completion_tokens`); `auto` reuses a field present in the ordinary request
  and otherwise uses `max_completion_tokens`. Responses uses `max_output_tokens`.
- Persist the summary, request counts, compression count, and hash coverage in
  `stateDirectory` (default `~/.dsh/generic-responses-context`). V1 trim knobs
  are not migrated; v2 starts new count/fold state after a v1 upgrade. If a
  successful-count save fails, the session lock remains for manual recovery
  rather than allowing an unrecorded success to reset the cycle.
- Continue replaying saved folds with `autoCompress: false`. Disabling the plugin
  or a channel bypasses all rewriting and sanitization, so the caller's original
  history may be sent upstream again. Summary calls transmit history to the
  selected provider; no zero-exfiltration or absolute privacy guarantee is made.
- Validation performed on Node.js 24.19.0 / pnpm 10.26.1: `pnpm run build`, `pnpm run check`, `pnpm test` (41 passed), `npm pack --dry-run --json`, `npm pack --json`, `node scripts/verify-vendor.mjs`, and `node scripts/verify-package.mjs` all passed. The archive integrity, actual file list and extracted file contents were checked against the pack result and current tree. The isolated package smoke test loaded only declared production dependencies and exercised local HTTP summary/fold/reload. No live-provider behavior or DSH host installation was tested.

## Historical upstream evidence — 1.x, not v2 verification

The original release entries below are preserved as historical upstream evidence.
Their trim settings, provider observations, and statements such as “Verified”
apply to the old 1.x implementation only. They are not evidence that v2 builds,
passes tests, reproduces those upstream outcomes, or bypasses provider limits.
Current v2 code and requirements take precedence over these historical claims.

## 1.5.0

- Expose the trim behavior through a validated plugin configuration form:
  `enabled`, `autoTrim`, `turnLimit`, `triggerTurns`, `targetTurns`,
  `keepFirstTurn`, `digestTurns`, and `digestChars`.
- Change the default target from 80 to 95 user turns so the default keeps the
  maximum context below the provider's 100-turn cap.
- Replace prior digest messages instead of accumulating them, and carry their
  summary forward into the new digest.
- Add `@deepseek-ai/schemastery` as a package dependency for the Config schema.

## 1.4.0

- Add automatic history trimming for xingchiapi Responses requests. At 95 user
  turns, keep the first task turn and the most recent 78 turns, replace the
  omitted turns with a compact digest, and send at most 80 user turns.
- Drop whole turns only, so function calls and their outputs stay paired.
- Verified on the real failing session `session-39d0180c-...`: 117 turns were
  trimmed to 80, the upstream returned `200 text/event-stream`, and the model
  produced a coherent continuation (324,331 input tokens).
- Document that trimming is lossy and does not reduce the token cost of a large
  retained window.

## 1.3.0

- Remove every session-affinity header for the xingchiapi Responses route:
  `session-id`, `x-session-id`, `session_id`, `x-client-request-id`, and
  `x-session-affinity`.
- Reset xingchiapi's `session_request_limit_exceeded` counter (100 requests per
  session identifier). Preserving `session_id` and `x-client-request-id` kept
  that counter attached to the original conversation even after
  `prompt_cache_key` was removed.
- Document that xingchiapi's separate `session_turn_limit_exceeded` counter
  (100 turns in the request history) is content-based and cannot be fixed by
  header removal; compact the session or start a new one.
- Trade-off: no upstream session affinity or prompt-cache reuse.

## 1.2.0

- Package the plugin for GitHub distribution: MIT license, changelog, install
  instructions, and a clean publish file list.
- Keep the final-boundary rewrite and diagnostic trail from 1.1.0.
- Handle an explicit `body: null` request without reading an inherited Request
  body.

## 1.1.0

- Move cleanup to the global `fetch` boundary used by the OpenAI SDK, after
  provider headers, authentication, and session affinity are merged.
- Remove `session-id`, `x-session-id`, and the top-level `prompt_cache_key`
  only for the xingchiapi Responses endpoint.
- Add the temp-directory diagnostic trail and the standalone bundle toggle.

## 1.0.0

- Initial Host-only bundle.
