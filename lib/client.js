// DSH browser module: React is provided by the client module loader, not Node.
window.__ModuleLoader__.load({
  id: '@local/xingchiapi-responses-cleanup',
  factory(require) {
    const { createElement: h, useState, useEffect, useRef, useSyncExternalStore } = require('react')
    const ns = 'xingchiapi-responses-cleanup'
    const pkg = '@local/xingchiapi-responses-cleanup'
    const repo = 'knobbymale/xingchiapi-responses-session-cleanup'
    function result(reply) {
      if (!reply.ok) throw new Error(reply.error.message)
      return reply.value
    }
    // Only offer the project's main channel. Never switch a fork, linked checkout
    // or private registry install to GitHub behind the user's back.
    function supportedSource(spec = '') {
      const source = spec.startsWith(pkg + '@') ? spec.slice(pkg.length + 1) : spec
      if (/^(?:file:|[a-z]:[\\/]|\/)/i.test(source) && /[\\/]local-xingchiapi-responses-cleanup-\d+\.\d+\.\d+\.tgz$/i.test(source)) return true
      const [url, ref] = source.split('#')
      const path = url.replace(/^(?:(?:git\+)?https:\/\/github\.com\/|(?:git\+)?ssh:\/\/git@github\.com\/|git@github\.com:|github:)/i, '').replace(/\.git$/i, '')
      return path.toLowerCase() === repo && (!ref || ref === 'main' || /^[a-f0-9]{40}$/i.test(ref))
    }
    function stableVersion(version) {
      if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) return null
      const parts = version.split('.').map(Number)
      return parts.every(Number.isSafeInteger) ? parts : null
    }
    async function githubJson(url) {
      const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) })
      if (!response.ok) throw new Error(`GitHub: HTTP ${response.status}`)
      return response.json()
    }
    async function newerRelease(ref, current) {
      const manifest = await githubJson(`https://raw.githubusercontent.com/${repo}/${ref}/package.json`)
      const next = stableVersion(manifest.version)
      if (manifest.name !== pkg || !manifest.dsh?.bundle?.patch || !next) throw new Error('Invalid release manifest')
      const different = next.findIndex((n, i) => n !== current[i])
      return different !== -1 && next[different] > current[different] ? manifest.version : null
    }
    function updater(remote) {
      let state = { phase: 'idle' }
      const listeners = new Set()
      const set = (phase, fields) => { state = { phase, ...fields }; for (const fn of listeners) fn() }
      return {
        snapshot: () => state,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        async run() {
          if (state.phase === 'checking' || state.phase === 'installing') return
          set('checking')
          try {
            const manager = remote.pluginManager
            if (!manager?.listBundles || !manager.installBundle) return set('unavailable')
            const inventory = async () => result(await manager.listBundles()).find((b) => b.name === pkg)
            const eligible = (b) => b?.installed && b.availability === 'profile' && b.removable && !b.readOnlyReason && supportedSource(b.source)
            const installed = await inventory()
            if (!eligible(installed)) return set('unsupported')
            const current = stableVersion(installed.version)
            if (!current) return set('unsupported')
            // A no-op check does not need the rate-limited GitHub REST API.
            if (!await newerRelease('main', current)) return set('current', { version: installed.version })
            const { object } = await githubJson(`https://api.github.com/repos/${repo}/git/ref/heads/main`)
            const sha = object?.sha
            if (object?.type !== 'commit' || typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('Invalid GitHub commit')
            const version = await newerRelease(sha, current)
            if (!version) return set('current', { version: installed.version })
            const beforeInstall = await inventory()
            if (!eligible(beforeInstall) || beforeInstall.version !== installed.version || beforeInstall.source !== installed.source) return set('changed')
            set('installing', { version })
            // The host owns installation and its permission, HMR and build checks.
            // Pin the *same* revision we inspected; do not remove the running plugin.
            const change = result(await manager.installBundle(`git+https://github.com/${repo}.git#${sha}`, { enabled: beforeInstall.enabled }))
            if (change.application === 'cancelled') return set('cancelled')
            if (change.error || change.application === 'failed') throw new Error(change.error?.diagnostic || change.error?.code || 'DSH install failed')
            if (change.bundle !== pkg || change.version !== version || !['applied', 'restart-required', 'overridden'].includes(change.application)) throw new Error('Could not verify installed version')
            set(change.application, { version })
          } catch (e) { set('error', { message: e?.message || String(e) }) }
        },
      }
    }
    function UpdateButton({ update, zh }) {
      const { phase, version, message } = useSyncExternalStore(update.subscribe, update.snapshot)
      const busy = phase === 'checking' || phase === 'installing'
      const status = {
        checking: zh ? '正在检查版本…' : 'Checking version…',
        installing: zh ? `正在安装 v${version}…` : `Installing v${version}…`,
        current: zh ? `无需更新，已安装 v${version}。` : `No update needed (installed v${version}).`,
        applied: zh ? `已更新至 v${version}。` : `Updated to v${version}.`,
        'restart-required': zh ? `已安装 v${version}，重启 DSH 后生效。` : `Installed v${version}. Restart DSH to apply.`,
        overridden: zh ? `已安装 v${version}，启用状态由更高优先级配置决定。` : `Installed v${version}; activation is overridden by profile settings.`,
        cancelled: zh ? '更新已取消。' : 'Update cancelled.',
        unavailable: zh ? '此 DSH 未提供插件安装接口。' : 'Plugin installation is unavailable on this DSH host.',
        unsupported: zh ? '当前安装来源或权限不支持一键更新，请从原来源更新。' : 'This installation cannot be updated here. Use its original source.',
        changed: zh ? '检查期间安装状态已改变，请重新检查。' : 'The installation changed while checking. Please check again.',
        error: zh ? `未能确认更新成功：${message}` : `Could not confirm update: ${message}`,
      }[phase]
      return h('fieldset', null,
        h('legend', null, zh ? '插件更新' : 'Plugin update'),
        h('p', null, zh ? `更新来源：GitHub ${repo}（main）。仅更新此插件。` : `Update source: GitHub ${repo} (main). Only this plugin is updated.`),
        h('button', { type: 'button', disabled: busy, onClick: update.run }, zh ? '一键更新' : 'Update plugin'),
        status && h('p', { role: phase === 'error' ? 'alert' : 'status' }, status))
    }
    function face(remote) {
      return {
        async load() {
          const [catalog, document] = await Promise.all([remote.llm.listProviders(), remote.settings.describe()])
          const settings = result(document)
          const entry = settings.namespaces.find((row) => row.ns === ns)
          if (!entry) throw new Error('Settings unavailable: ' + ns)
          const selected = entry.value.selectedProviders ?? []
          const rows = new Map(result(catalog).map(({ id, name }) => [id, name]))
          for (const id of selected) if (!rows.has(id)) rows.set(id, id)
          return { rows: [...rows], selected, revision: entry.revision, writable: settings.writable }
        },
        async save(selectedProviders, revision) {
          result(await remote.settings.update(ns, { selectedProviders }, revision))
        },
        subscribe(refresh) {
          const list = remote.$on('llm/adapters-updated', refresh)
          const settings = remote.$on('settings/document-updated', (key) => { if (key === ns) refresh() })
          return () => { list(); settings() }
        },
      }
    }
    function Picker({ api, zh }) {
      const [view, setView] = useState(null), [error, setError] = useState(''), [saving, setSaving] = useState(false)
      const [epoch, setEpoch] = useState(0)
      const refresh = () => setEpoch((n) => n + 1)
      useEffect(() => api.subscribe(refresh), [api])
      useEffect(() => {
        let live = true
        api.load().then((value) => { if (live) setView(value) }, (e) => { if (live) { setView(null); setError(e.message) } })
        return () => { live = false }
      }, [api, epoch])
      async function toggle(id, checked) {
        setSaving(true); setError('')
        try { await api.save(checked ? [...new Set([...view.selected, id])] : view.selected.filter((v) => v !== id), view.revision) }
        catch (e) { setError(e.message) }
        finally { refresh(); setSaving(false) }
      }
      return h('fieldset', null,
        h('legend', null, zh ? '指定提供商' : 'Selected providers'),
        h('p', null, zh ? '仅对已勾选的提供商和已启用的匹配渠道按步数压缩。全不选时，所有请求原样发送。' : 'Count and compress only checked providers on enabled matching channels. Leave all unchecked for complete pass-through.'),
        view && !view.rows.length && h('p', null, zh ? '尚无可选提供商。请先在模型设置中配置。' : 'No providers available. Configure one in Model settings first.'),
        view?.rows.map(([id, name]) => h('div', { key: id }, h('label', null,
          h('input', { type: 'checkbox', checked: view.selected.includes(id), disabled: saving || !view.writable, onChange: (e) => toggle(id, e.target.checked) }), ' ', name === id ? id : `${name} (${id})`))),
        !view && !error && h('p', { role: 'status' }, zh ? '正在读取提供商…' : 'Loading providers…'),
        error && h('p', { role: 'alert' }, error, ' ', h('button', { type: 'button', onClick: () => { setError(''); refresh() } }, zh ? '刷新' : 'Refresh')))
    }
    function Settings({ api, update }) {
      const zh = /^zh/i.test(document.documentElement.lang || navigator.language)
      return h('div', null, h(UpdateButton, { update, zh }), h(Picker, { api, zh }))
    }
    function QuickButton({ sessionId, useAccess, useSession, compact }) {
      const allowed = useAccess('commands/execute'), unavailable = useSession((s) => s.running || s.removed)
      const [feedback, setFeedback] = useState(null), guard = useRef(false), live = useRef(false)
      useEffect(() => { live.current = true; return () => { live.current = false } }, [])
      const zh = /^zh/i.test(document.documentElement.lang || navigator.language)
      const text = feedback?.text || ''
      const mode = text.startsWith('[QC_V4_SOURCE]') ? 'handoff' : /^\[QC_SAVE_(PENDING|BLOCKED)\]/.test(text) ? 'save' : feedback?.retry || ''
      const hasHandoff = text.startsWith('[QC_HANDOFF]')
      async function click() {
        if (!allowed || unavailable || !sessionId || guard.current) return
        guard.current = true
        if (hasHandoff) {
          try {
            await navigator.clipboard.writeText(text.slice(text.indexOf('\n\n') + 2))
            if (live.current) setFeedback({ ...feedback, copied: true })
          } catch { if (live.current) setFeedback({ ...feedback, manualCopy: true }) }
          finally { guard.current = false }
          return
        }
        setFeedback({ kind: 'pending' })
        try {
          const outcome = await compact(sessionId, mode)
          if (live.current) setFeedback(outcome.kind === 'error' ? { ...outcome, retry: mode } : outcome)
        } catch (error) { if (live.current) setFeedback({ kind: 'error', text: error.message, retry: mode }) }
        finally { guard.current = false }
      }
      const pending = feedback?.kind === 'pending', error = feedback?.kind === 'error'
      const label = pending ? (zh ? '处理中…' : 'Working…') : hasHandoff ? (zh ? '复制交接' : 'Copy handoff') : mode === 'handoff' ? (zh ? '生成交接' : 'Prepare handoff') : mode === 'save' ? (zh ? '重试保存' : 'Retry save') : (zh ? '快捷压缩' : 'Quick compact')
      const hint = hasHandoff ? (zh ? '交接已生成，可从命令结果中复制；原会话尚未确认保存。' : 'Copy the handoff from the command result. Session persistence is not confirmed.') : text || (zh ? '在本地压缩当前会话，不发送模型请求' : 'Compact this conversation locally without a model request')
      const counts = feedback?.text?.match(/(\d+) → (\d+) 轮/)
      const badge = hasHandoff ? (feedback.copied ? ' ✓' : feedback.manualCopy ? (zh ? ' · 请手动复制' : ' · Copy manually') : '') : mode ? '' : error ? (zh ? ' · 失败' : ' · Failed') : text.startsWith('[QC_SAVED]') ? (zh ? ' · 已保存' : ' · Saved') : counts ? ` · ${counts[1]}→${counts[2]}` : feedback?.kind === 'success' ? (zh ? ' · 未修改' : ' · Unchanged') : ''
      return h('span', null,
        h('button', { type: 'button', disabled: !sessionId || !allowed || unavailable || pending, onClick: click, title: hint, 'aria-label': label }, label, badge),
        text && h('span', { role: error ? 'alert' : 'status', style: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' } }, hint))
    }
    return {
      inject: ['slots', 'remote'],
      apply(ctx) {
        ctx.inject(['remote.commands'], (child) => {
          const compact = async (id, mode = '') => {
            if (!['', 'save', 'handoff'].includes(mode)) throw new Error('Unknown quick-compact action')
            const reply = result(await child.remote.commands.execute(id, mode ? `/quick-compact ${mode}` : '/quick-compact', []))
            if (!reply?.result) throw new Error('DSH 未提供 /quick-compact；请检查插件是否已加载。')
            return reply.result
          }
          child.slots.inject('conversation.input.right', () => child.slots.register({
            name: 'conversation.input.right', id: ns + '.quick-compact', order: 100, label: '快捷压缩', inject: () => ({ compact }),
          }, (props) => h(QuickButton, { ...props, key: props.sessionId })))
        })
        ctx.inject(['remote.llm', 'remote.settings', 'remote.pluginManager'], (child) => {
          const api = face(child.remote), update = updater(child.remote)
          child.slots.inject('plugins.bundle.config', () => child.slots.register({
            name: 'plugins.bundle.config', key: pkg, inject: () => ({ api, update }),
          }, Settings))
        })
      },
    }
  },
})
