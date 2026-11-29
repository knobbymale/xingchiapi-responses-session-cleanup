# Configurable channel context compression

A toggleable DSH Host plugin for OpenAI Responses and Chat Completions compatible channels. It uses **acp-kernel from billion-context** to replace older history with a bounded local digest or a model-generated summary, retains recent history, and replays the saved fold on subsequent requests.

The package remains `@local/xingchiapi-responses-cleanup` and the Cordis bundle ID remains `xingchiapi-responses-cleanup`. Existing installations keep those identifiers; the v2 behavior is no longer limited to xingchiapi. Runtime requires **Node.js >=20.3**, including `AbortSignal.any` support.

## 如果 2.4.0 提示「摘要已应用于当前运行，但保存失败」

先停止重复压缩，保持窗口打开。**更新或重启前，把仍可见的任务、待继续的目标、最新进展和未发送的草稿复制到本地。** 旧版可能在内存中留下 DSH v4 写入器不接受的消息；这不是上游的 100 轮报错，也不一定是磁盘已满。

加载 2.4.1 后，在原会话执行 `/quick-compact save`。这个命令只向 DSH 请求保存，不生成另一份摘要。看到 `[QC_SAVED]` 表示宿主已确认。临时 I/O 故障请先按提示处理再点「重试保存」。如果出现 `[QC_V4_SOURCE]`，已有旧格式消息阻塞写入队列；更新不会改写这些事件。点「生成交接」再点「复制交接」，或执行 `/quick-compact handoff` 并从命令结果手动复制，到新会话继续。交接使用当前可见文本，不调用上游模型；它不是完整备份，不包含未提交的输入，也不会让原会话变成已保存。不要删除锁文件或覆盖会话日志。

## 已经报错、约 115 轮：在原会话里快捷压缩

1. 加载 2.4.1 或更高版本，勾选这个会话使用的提供商，等失败的运行结束。**不用清空历史，也不要先重发任务。**
2. 点击输入框工具栏、模型选择器左侧的 **快捷压缩**，或使用插件命令 `/quick-compact`。按钮作用于当前会话，不发送输入框里的草稿，不产生上游摘要请求。它不是 DSH 原生 `/compact`。
3. 命令结果会显示可见模型回复的前后轮数和所选片段的估计 token 数。低于渠道上限后重发任务。若仍有至少 100 轮，可再压缩一个安全片段；如提示无法继续缩小，不会强删附件、指令或工具对。账号或服务端累计请求硬配额不能靠本地压缩重置。

**What the button changes:** This is an explicit maintenance operation on the actual DSH session, not just a wire rewrite. It also works with automatic compression off, but requires a selected provider, session command access and an idle agent. It always uses local excerpts regardless of the automatic summary mode. It keeps the latest human request, the configured recent window, system/developer instructions, opaque blocks and complete tool groups intact. It prefers a region containing more model replies, commits only when the host estimates the replacement is smaller, and flushes before reporting success. The append-only event log survives; future routes in that conversation see the new surface. If durable storage fails after the replacement, keep the chat open and fix storage rather than assuming it was saved.

The checkpoint starts a new wire-state generation; the old files are not deleted. A still-matching parent fold is retained if a middle-span replacement left its covered prefix untouched. Copied summary text does not authorize switching generations. For local summaries, bounded excerpts of constraints, decisions, errors and next steps compete by role, specificity and recency. The digest is not a lossless transcript or a guarantee that an old error is still current.

## Select providers in Settings (2.1)

**设置 → 插件 → 通用渠道上下文压缩 → 指定提供商**：勾选要按步数压缩的 DSH 提供商，可多选，改动对新请求生效。默认全不选，效果等同未安装：不计步、不读取或写入会话状态、不摘要，也不清理请求头。取消勾选不会删除已有计数或摘要；重新勾选后继续。未勾选时透传的是调用方原文，而不是之前保存的摘要。

Open the bundle detail page in **Settings → Plugins**. Check the registered providers you want. The picker shows the display name and the exact DSH route ID where they differ. It stores **case-sensitive route IDs**, never model names, URLs, API keys or caller-supplied provider headers. Two providers sharing one endpoint, model and session have independent counts and folds. The host reads `options.provider` from the DSH `llm/stream` waterfall, including lazy and concurrent streams. Requests outside that scope, auxiliary calls tagged with a `purpose`, and unselected routes are untouched. Clearing the last box removes the fetch/stream interception; in-flight requests already admitted can finish.

Both gates must match: a selected DSH provider **and** an enabled compatible endpoint in `channels`. Selecting a provider does not create a DSH provider or enable a disabled channel. The picker persists only `selectedProviders`; it does not replace channel settings. If the host lacks the provider waterfall there is no URL-only fallback.

## Channels and configuration

The plugin configuration defines the channel list. Each enabled channel matches only outgoing `POST` requests to its exact origin and API path: `baseURL` plus `/responses` or `/chat/completions`. HTTPS is required except for HTTP loopback endpoints. Configure the provider route and credentials in DSH as usual; this plugin does not create a route or supply API credentials.

The xingchiapi Responses channel preset is enabled with session-identifier cleanup, but **no provider is selected by default**. OpenAI Responses and DeepSeek Chat Completions are available but disabled until selected. Add compatible providers as additional channel rows. An explicit `channels` list replaces the default list, so include every channel you want available.

Use this as the bundle entry's `config:` block (if editing only its value, copy the fields below `config:`). Replace the custom example URL with your compatible provider's real API base URL. The custom channel is deliberately enabled in this example; OpenAI and DeepSeek remain optional.

```yaml
config:
  enabled: true
  selectedProviders: [xingchiapi]  # replace with the exact DSH route ID(s); [] = no interception
  autoCompress: true
  compressEvery: 95
  preserveRecentMessages: 6
  summaryMode: auto  # auto | local | model
  summaryMaxTokens: 4096
  summaryTimeoutMs: 120000
  summaryChunkChars: 60000
  stateDirectory: ""
  channels:
    - id: xingchiapi
      enabled: true
      baseURL: https://api.xingchiapi.com/v1
      api: responses
      historyTurnLimit: 100  # already the default for this endpoint
      clearSessionIdentifiers: true
      sessionHeader: ""
    - id: openai
      enabled: false
      baseURL: https://api.openai.com/v1
      api: responses
      clearSessionIdentifiers: false
      sessionHeader: ""
    - id: deepseek
      enabled: false
      baseURL: https://api.deepseek.com/v1
      api: chat-completions
      clearSessionIdentifiers: false
      sessionHeader: ""
      summaryTokenField: max_tokens
    - id: custom-compatible
      enabled: true
      baseURL: https://api.example.com/v1
      api: responses
      clearSessionIdentifiers: false
      sessionHeader: x-my-stable-session
```

To use the custom channel with Chat Completions, change its `api` to `chat-completions`. `baseURL` is the API base, not the complete endpoint. Channel IDs and derived endpoints must be unique. `sessionHeader` names a header your client actually supplies; it does not add that header. Leave it empty to use automatic session detection.

| Global field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Enable the plugin. `false` bypasses all rewriting, including session cleanup. |
| `selectedProviders` | `[]` | DSH route IDs selected in the plugin page. A missing or empty list bypasses everything. |
| `channels` | xingchiapi enabled; OpenAI/DeepSeek disabled | Channel selection, protocol, matching, and per-channel cleanup. |
| `autoCompress` | `true` | Create folds on the successful-request cycle and on a model-turn limit. `false` disables both triggers but still replays existing folds. |
| `compressEvery` | `95` | Successful ordinary model requests per compression cycle, not user turns or history-item count. |
| `preserveRecentMessages` | `6` | Minimum recent ordinary history items to retain; tool/reasoning groups may require retaining more. |
| `summaryMode` | `auto` | Local excerpts on turn-limited channels, model summaries on others. `local` never makes a summary request; `model` requires a successful model summary. |
| `summaryMaxTokens` | `4096` | Maximum output tokens for a model summary request. The local draft uses at most `min(8192, 2 × summaryMaxTokens)` UTF-16 units, not a tokenizer. |
| `summaryTimeoutMs` | `120000` | Timeout for each summary request, in milliseconds. |
| `summaryChunkChars` | `60000` | Maximum characters per summary-input fragment; longer prefixes are summarized in fragments with a running summary. |
| `stateDirectory` | empty | Empty uses `~/.dsh/generic-responses-context` under the current OS user's home directory. Set an explicit directory to choose another location. |

Each channel has `id`, `enabled`, `baseURL`, `api` (`responses` or `chat-completions`), `clearSessionIdentifiers`, optional `sessionHeader` and `historyTurnLimit`, and `summaryTokenField`. For Chat summaries, `summaryTokenField: auto` reuses `max_completion_tokens` or `max_tokens` when present on the ordinary request, and otherwise uses `max_completion_tokens`; explicitly select either field to override. Responses summaries use `max_output_tokens`. The plugin wraps the final fetch boundary after provider headers and authentication are merged. Unmatched endpoints and disabled channels pass through unchanged; a trailing slash on the complete outgoing API path does not match.

## Successful-request cycles

The counter advances once for a **successfully completed ordinary model request**, including a model continuation after a tool result. Several model requests can belong to a single user turn. HTTP failures, cancelled requests, incomplete streams, and the plugin's own summary requests do not advance it. A successful HTTP status alone does not establish model completion. Streaming responses count only at normal EOF after terminal success; Chat Completions also requires `[DONE]`. Chat results stopped by `length`, `content_filter`, or an unknown finish reason do not count. If Chat requests `n` choices, all requested choice indexes must finish successfully; together they count as **one** request. Consumers must drain an SSE body to EOF or cancel it: receiving the terminal frame while a read is still pending is not EOF.

With `compressEvery: 95`, the first 95 successful ordinary requests establish the first cycle. Compression runs **before request 96** is sent. After another 95 successful ordinary requests, it runs **before request 191**, then before 286, and so on. This assumes no earlier turn-limit fold; failed or cancelled attempts do not consume a position in the cycle. The count is local to the stable provider/channel/session state and persists across restarts.

When compression is due, the adapter selects a safe older prefix and applies the chosen digest through the vendored kernel. It saves the summary and hash coverage before resetting the cycle and sending the compacted request. Model summarization asks the same channel/model and may require several upstream requests. Explicit refusals (including refusals accompanied by text), invalid summaries, and kernel or persistence failures block the compacted request. Retry with the same complete history and stable session ID.

This policy is not the v1 user-turn trim and does not promise a particular provider history-item limit, token budget, or exemption from upstream quotas. Summarization is lossy and can omit or distort details.

### Resuming at the 100-model-turn limit

**xingchiapi 推荐保持 `summaryMode: auto`。** 插件在默认 95 个成功请求的周期到期时，或待发送历史已达 100 轮时，直接在本地摘录旧历史；压缩本身不会再请求同一个模型。最近的消息、完整工具调用组及当前任务按原规则保留。直接继续发送任务即可，无需先执行 `/compact`。本策略用于插件的自动压缩，不接管 DSH 原生 `/compact`，也不重置账号或服务端硬配额。

In `auto`, a positive channel `historyTurnLimit` or an ordinary turn-limit rejection selects local compression. Elsewhere a model summary is tried first; if a summary chunk returns HTTP 400/429 with the exact JSON code `session_turn_limit_exceeded` or `session_request_limit_exceeded`, partial model output is discarded and the fold is built locally. A saved local fold keeps using local compression in `auto`. Other errors, rate limits, cancellations and refusals do not cause this fallback. `summaryMode: local` forces zero **summary** requests on every selected channel; `model` opts into the previous semantic-only behavior.

The local digest quotes bounded excerpts of the first and latest user messages and recent visible assistant text, plus recent tool names. It is not a semantic summary: decisions in the middle or details buried in old tool results can be lost. It does not copy raw tool arguments/results or hidden reasoning into the digest. When switching from a semantic fold, it retains a bounded excerpt of the saved summary instead of reopening its covered originals. Ordinary traffic still includes the digest and the protected recent suffix, including any recent tool results.

For the xingchiapi Responses endpoint, `historyTurnLimit` defaults to **100**. Even on the first local request, the plugin checks the history remaining **after** replaying any saved fold. A visible assistant reply or a tool-only step counts as a model turn; reasoning, parallel calls and their results in the same burst do not count as extra turns. At the limit, the old prefix is summarized before the task is sent. This does not depend on the UI's user-turn count or token percentage. Custom channels can set `historyTurnLimit` on their channel row; `0` disables preflight and is the default for other endpoints.

The upstream may count turns differently. If an ordinary request that was not just compacted receives a small HTTP 400 JSON error (up to 64 KiB) with `error.code` or `code` exactly `session_turn_limit_exceeded`, the plugin folds a new safe prefix and resends the same task **once**. It does not resend on other errors, parse error messages for keywords, or replay an interrupted stream. If no new prefix can be folded or the retry is rejected, the upstream error remains visible. A failed summary never sends a retry. Both triggers require `autoCompress: true`, a selected provider and an enabled matching channel.

## Stable sessions and complete history

For every matched enabled channel, send a stable identifier for the same conversation. With an empty `sessionHeader`, the adapter checks these headers in order:

1. `x-acp-session`
2. `session_id`
3. `session-id`
4. `x-session-id`

A configured `sessionHeader` replaces that automatic header list. If no selected header contains a value, the adapter falls back to `metadata.session_id`, then `metadata.conversation_id` in the request body. A missing or invalid stable identifier fails closed. Request IDs, including `x-client-request-id`, are not session identities; do not use a random per-request value as `sessionHeader`.

The caller must continue providing the **full original history**, including items already covered by a saved fold. The plugin validates that prefix against saved hashes and substitutes the fold itself. For Responses, do not use `previous_response_id`, `conversation`, or `item_reference` in place of full input history. Background responses are unsupported. A string `input` is accepted as one user item, but it does not replace the full-history requirement for a continuing session.

Editing, forking, truncating, or natively compacting an already covered prefix causes `HISTORY_DIVERGED`: the ordinary request is blocked rather than silently replaying inconsistent state or sending the old prefix. Use a new stable session ID for an intentional fork or edited history. Changing the channel ID, endpoint, protocol, state directory, or stable session identifier can select new state; it does not carry the old fold or request count forward. Rotating API credentials preserves the same session state and fold. For separate tenants, use distinct channel IDs or stable session IDs.

Leading system/developer messages and Responses top-level `instructions` remain in the ordinary request. System/developer messages embedded after ordinary history are rejected. Tool calls and outputs must have complete, unique, ordered call-ID pairs. Legacy Chat `function_call`/`role: function` groups must also be complete. Fold boundaries keep those groups and related Responses reasoning bursts together. Media and other unsupported prefix items can prevent a safe fold; if no additional safe prefix exists when compression is due, the request is blocked for explicit resolution instead of dropping those items.

## Session-identifier cleanup

Cleanup is **per channel**, controlled by `clearSessionIdentifiers`; its default is `true` for xingchiapi and `false` for the other built-in channels. The stable session is identified locally before outgoing cleanup.

When enabled for an ordinary request, cleanup removes:

- headers `x-acp-session`, `session_id`, `session-id`, `x-session-id`, `x-client-request-id`, `x-session-affinity`, and any configured `sessionHeader`;
- top-level body fields `prompt_cache_key`, `session_id`, and `conversation_id`;
- `metadata.session_id` and `metadata.conversation_id`.

For a turn-limit fold, any caller-supplied `idempotency-key` or `x-idempotency-key` is scoped to the new folded payload so the upstream does not replay a cached rejection. The derived key is stable across retries and reloads. Other header values, including authentication, are retained; `content-length` is recalculated for the rewritten body. Summary requests also clear these known session identifiers and idempotency headers. Cleanup can affect session affinity and cache reuse. It does not sanitize arbitrary custom headers or fields and does not establish a privacy or quota guarantee.

## Local state and privacy

The default state directory is `~/.dsh/generic-responses-context` (`%USERPROFILE%\.dsh\generic-responses-context` on a typical Windows installation). Each hashed state key separates provider route ID, channel, endpoint, protocol, and stable session identity; it does not include API credentials. State includes the saved **summary, cycle and lifetime counts, compression count, and SHA-256 coverage hashes** for folded history items. It is not a full raw-history archive, but summaries can contain sensitive conversation details and hashes are not a privacy boundary. Protect the directory, its backups, and shared-machine access.

Ordinary requests send the chosen summary (including any verbatim local excerpts) and the retained recent history to the selected provider. Only model summary requests separately transmit the selected historical prefix, or the previous summary plus newly covered history. Authentication is required and forwarded to that provider. This plugin makes **no zero-exfiltration or absolute privacy guarantee**. A fold changes future request content; it does not erase data already received or retained by the provider.

While the plugin is enabled, `autoCompress: false` stops creating new folds but **continues replaying an existing saved summary**. The successful-request counter still advances. Re-enabling automatic compression after the threshold has been reached makes a new fold due on the next ordinary request.

Disabling the bundle, setting global `enabled: false`, deselecting a provider, or disabling a channel is a complete bypass, including no sanitization. The caller's original history and identifiers are then sent unchanged; previously folded raw history may be sent upstream again. Re-enabling can replay a saved fold only if the original prefix still matches. Deleting state similarly removes the saved fold and count, allowing the caller's original history to be sent again. Do not use disabling or deleting state as a privacy-preserving reset.

State access is serialized per session, with a lock file to reject conflicting processes. Invalid or unreadable saved state fails closed. In particular, a saved compression count without its fold, or contradictory cycle/lifetime counts, blocks both summary and ordinary traffic rather than replaying original history. If saving the count of an already successful request fails, the adapter preserves the lock; subsequent requests fail with `STATE_BUSY` until manual recovery, preventing an unrecorded success from silently resetting the cycle. Resolve the storage failure and confirm that no process is using the session before touching a leftover `.lock` file. After `COMPLETION_SAVE_FAILED`, reconcile or restore the successful-request count and saved fold before removing the lock; deleting the lock alone resumes stale counts and breaks the cycle guarantee. A crash can also leave uncertain in-flight completion, which requires explicit reconciliation.

## Install and upgrade

**一键更新（2.2.0 起）：** 打开 **设置 → 插件 → 通用渠道上下文压缩 → 插件更新**，点击 **一键更新**。已是最新版时不会重新安装；提示需要重启时，请在方便时重启 DSH。从没有此按钮的旧版升级，需要先手动安装一次带按钮的版本。

The button checks the stable `package.json` version on [this repository’s main branch](https://github.com/knobbymale/xingchiapi-responses-session-cleanup/tree/main) only on click. It supports profile installations from this repository or the project's named local `.tgz` packages. A newer version is verified at a specific commit and installed from that commit by the DSH plugin manager, retaining the bundle selection. It does not uninstall the plugin, approve builds, update other plugins, or write provider settings or session state. Linked development directories, forks and registry installs should be updated from their original source. Network, GitHub rate limit and host permission failures are shown on the page.

**From 2.0:** `selectedProviders` is not inferred from old channel IDs. Explicitly opt in after upgrade. A 2.0 state file or lock for the same channel/session has no provider owner: selected traffic stops with `UNSCOPED_STATE` rather than guessing, mixing histories, or resending a previously folded prefix. Leave the old files intact. For a fresh conversation, start with a new stable session ID and only the history you intend to send. If retaining a verified single-owner session, stop all writers and back up the directory before any manual migration; never blindly delete a lock or discard an old fold. For an offline, verified migration, keep the original in a backup **outside** the active directory, retain the JSON contents unchanged, and use `SHA256(UTF8(JSON.stringify([oldKey, providerId]))) + ".json"` as the new filename (`oldKey` is the original 64-character filename without `.json`). Do not overwrite an existing destination or migrate ambiguous/mixed-provider state.

The package is distributed from its Git repository. In DSH, open **Plugins → Add plugin**, enter the repository URL, and enable the bundle. Keep the package root intact, including the entry point, `lib/`, generated `dist/`, vendored source/notices, Cordis patch, and locales. Enable only one copy of this fetch wrapper per process.

The package name `@local/xingchiapi-responses-cleanup` and Cordis bundle ID `xingchiapi-responses-cleanup` are unchanged. The Plugins configuration form now exposes generic channels and successful-request compression settings.

The old `autoTrim`, `turnLimit`, `triggerTurns`, `targetTurns`, `keepFirstTurn`, `digestTurns`, and `digestChars` knobs are **not migrated or used by v2**. Replace them with the new configuration explicitly. V2 starts new local count/fold state after upgrading from v1; it cannot reconstruct successful-request counts or semantic summaries from the old trim settings or diagnostic trail. Existing provider-side history and limits do not reset simply because the plugin was upgraded.

## Attribution and licensing

This product uses **acp-kernel** and **billion-context** by **ranxianglei**:

- <https://github.com/ranxianglei/acp-kernel>
- <https://github.com/ranxianglei/billion-context>

The vendored source is pinned to billion-context commit **`24ba3ad09e82bdeddbc44aaa65545681ef4213bf`**, whose in-repository kernel version is **`0.0.214`**. It is not a floating npm kernel dependency. The host adapter supplies channel matching, summary calls, successful-request counting, and persistence; the kernel supplies compression application and rendering, not the 95-request policy or the LLM transport.

The project's own code is MIT-licensed in [LICENSE](<LICENSE>). The retained upstream license in [the vendored LICENSE](<vendor/billion-context-kernel/LICENSE>) contains the MIT license and an **additional product-surface attribution term** requiring visible credit and upstream links. Preserve those notices and attribution when redistributing. [SOURCE.md](<vendor/billion-context-kernel/SOURCE.md>), [UPSTREAM-PROVENANCE.md](<vendor/billion-context-kernel/UPSTREAM-PROVENANCE.md>), and [upstream-package.json](<vendor/billion-context-kernel/upstream-package.json>) record the source, provenance, and version.

## Validation status

Validation was run locally on the current v2 working tree (Node.js 24.19.0, pnpm 10.26.1); it did not contact a real model provider or install the plugin into DSH.

Commands and results:

```powershell
pnpm run build
pnpm run check
pnpm test
New-Item -ItemType Directory -Force .session-state | Out-Null
npm pack --dry-run --json --cache .session-state/npm-cache > .session-state/pack-dry-run.json
npm pack --json --cache .session-state/npm-cache > .session-state/pack-result.json
node scripts/verify-vendor.mjs
node scripts/verify-package.mjs
```

All commands above passed. `build` generated `dist/kernel.js`; `test` rebuilt it and passed 76 tests. `verify-vendor` compared 87 source files plus 3 license/metadata files byte-for-byte against the local upstream checkout verified against the pinned commit. It requires a local upstream checkout at `.upstream/billion-context-source`, or an explicit checkout path as its first argument; that checkout is not needed at runtime. `verify-package` uses the JSON inventory from `npm pack`, system `tar`, and physical copies of the declared production dependency closure from the development install. It verifies the archive SHA-512 against the pack result, checks the actual tar inventory and compares every extracted file with this working tree. It blocks ESM and CommonJS imports outside the isolated tree and runs a local HTTP summary/fold/reload smoke test with no development dependencies. This is an isolated archive verification, not a fresh registry installation.

The 76 automated tests use real local HTTP captures for both protocols and cover the 95-step cadence (compression before requests 96 and 191), cold 100-turn tool histories, zero-call local compression, mid-chunk limit fallback, bounded turn-limit recovery, persistence/reload, folded-prefix omission, summary chunking/failure/retry, HTTP/JSON/SSE errors, cancellation, locks/write failures, live provider selection/clearing, shared-endpoint isolation, settings write conflicts, session/channel behavior, history divergence, tool/reasoning grouping, and one-click update source, version and host-result handling. The isolated archive smoke test also verifies the generated kernel and configuration work without reaching into the checkout or loading development dependencies. A separate headless Chrome/React check with mock DSH settings services exercised the displayed provider checkboxes, selection and clearing. A headless Chrome/React update check used a mock plugin manager to verify clicking the button, suppressing duplicate installs, reporting a required restart and retaining the provider selection. The optional `node scripts/verify-quick-session.mjs <DSH node_modules>` smoke now writes a synthetic 115-reply conversation with the installed JSONL encoder, reads it from a temporary file with strict current-format validation, and checks the restored projection and recent suffix. It passed with both v3 and v4; the v4 regression also verifies rejection of the old source kind. A headless Chrome/React composer check with a mock command service exercised click, duplicate submission, session switching, permission denial and draft preservation. No live-provider compatibility, real credentials, or end-to-end DSH host installation was tested; provider-specific request limits and summary quality remain unverified.
