// DSH browser module: React is provided by the client module loader, not Node.
window.__ModuleLoader__.load({
  id: '@local/xingchiapi-responses-cleanup',
  factory(require) {
    const { createElement: h, useState, useEffect } = require('react')
    const ns = 'xingchiapi-responses-cleanup'
    function result(reply) {
      if (!reply.ok) throw new Error(reply.error.message)
      return reply.value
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
    function Picker({ api }) {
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
      const zh = /^zh/i.test(document.documentElement.lang || navigator.language)
      return h('fieldset', null,
        h('legend', null, zh ? '指定提供商' : 'Selected providers'),
        h('p', null, zh ? '仅对已勾选的提供商和已启用的匹配渠道按步数压缩。全不选时，所有请求原样发送。' : 'Count and compress only checked providers on enabled matching channels. Leave all unchecked for complete pass-through.'),
        view && !view.rows.length && h('p', null, zh ? '尚无可选提供商。请先在模型设置中配置。' : 'No providers available. Configure one in Model settings first.'),
        view?.rows.map(([id, name]) => h('div', { key: id }, h('label', null,
          h('input', { type: 'checkbox', checked: view.selected.includes(id), disabled: saving || !view.writable, onChange: (e) => toggle(id, e.target.checked) }), ' ', name === id ? id : `${name} (${id})`))),
        !view && !error && h('p', { role: 'status' }, zh ? '正在读取提供商…' : 'Loading providers…'),
        error && h('p', { role: 'alert' }, error, ' ', h('button', { type: 'button', onClick: () => { setError(''); refresh() } }, zh ? '刷新' : 'Refresh')))
    }
    return {
      inject: ['slots', 'remote', 'remote.llm', 'remote.settings'],
      apply(ctx) {
        const api = face(ctx.remote)
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: '@local/xingchiapi-responses-cleanup', inject: () => ({ api }),
        }, Picker))
      },
    }
  },
})
