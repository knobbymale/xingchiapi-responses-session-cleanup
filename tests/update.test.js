import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
const pkg = '@local/xingchiapi-responses-cleanup', repo = 'knobbymale/xingchiapi-responses-session-cleanup', sha = 'a'.repeat(40)
const base = `https://raw.githubusercontent.com/${repo}/`, git = `git+https://github.com/${repo}.git`
const ok = (value) => ({ ok: true, value })
const manifest = { name: pkg, version: '2.10.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }

function fixture({ bundle, read, install, list } = {}) {
  const installed = { name: pkg, source: git, version: '2.9.0', availability: 'profile', installed: true, removable: true, enabled: false, ...bundle }
  const urls = [], installs = []
  const manager = {
    listBundles: () => list?.() ?? ok([installed]),
    installBundle(spec, options) {
      installs.push({ spec, options: { ...options } })
      return install?.() ?? ok({ application: 'applied', version: manifest.version, bundle: pkg })
    },
  }
  let plugin, update
  const fetch = async (url, options) => {
    urls.push(url)
    assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error')
    const reply = await read?.(url)
    if (reply) return reply
    if (url === `https://api.github.com/repos/${repo}/git/ref/heads/main`) return Response.json({ object: { type: 'commit', sha } })
    assert.ok([base + 'main/package.json', base + sha + '/package.json'].includes(url))
    return Response.json(manifest)
  }
  runInNewContext(client, { window: { __ModuleLoader__: { load(m) { plugin = m } } }, fetch, AbortSignal })
  plugin.factory(() => ({})).apply({ inject(_, run) { run(this) }, remote: { pluginManager: manager }, slots: {
    inject(_, run) { run() }, register(row) { if (row.name === 'plugins.bundle.config') update = row.inject().update },
  } })
  return { update, installs, urls }
}

test('one click checks stable versions numerically and installs exactly the inspected commit once', async () => {
  for (const source of [git, `github:${repo}#main`, `${git}#${'b'.repeat(40)}`, 'file:C:\\Plugins\\local-xingchiapi-responses-cleanup-2.9.0.tgz']) {
    const { update, installs, urls } = fixture({ bundle: { source } })
    assert.equal(urls.length, 0, 'no network check on page load')
    const phases = [], off = update.subscribe(() => phases.push(update.snapshot().phase))
    await Promise.all([update.run(), update.run()]); off()
    assert.deepEqual(phases, ['checking', 'installing', 'applied'])
    assert.deepEqual(installs, [{ spec: `${git}#${sha}`, options: { enabled: false } }])
    assert.equal(update.snapshot().version, '2.10.0')
  }
})

test('already-current or newer installations need no GitHub API request and never downgrade', async () => {
  for (const version of ['2.10.0', '3.0.0']) {
    const { update, installs, urls } = fixture({ bundle: { version } })
    await update.run(); assert.equal(update.snapshot().phase, 'current')
    assert.deepEqual(installs, []); assert.deepEqual(urls, [base + 'main/package.json'])
  }
})

test('a different source, protected profile, lost permission or changed installation is never replaced', async () => {
  for (const bundle of [{ source: 'github:other/fork' }, { source: git + '#feature' }, { source: 'link:/development' }, { source: `${pkg}@^2` }, { removable: false }, { installed: false }, { availability: 'installation' }]) {
    const { update, urls, installs } = fixture({ bundle })
    await update.run(); assert.equal(update.snapshot().phase, 'unsupported'); assert.deepEqual(urls, []); assert.deepEqual(installs, [])
  }
  let reads = 0
  const f = fixture({ list: () => ++reads > 1 ? ok([]) : undefined })
  await f.update.run(); assert.equal(f.update.snapshot().phase, 'changed'); assert.deepEqual(f.installs, [])
  const denied = fixture({ list: () => ({ ok: false, error: { message: 'access denied' } }) })
  await denied.update.run(); assert.match(denied.update.snapshot().message, /access denied/); assert.deepEqual(denied.urls, [])
})

test('rate limits, invalid refs or pinned manifests cannot start installation; errors allow retry', async () => {
  for (const read of [
    () => new Response(null, { status: 403 }),
    (url) => url.includes('api.github') && Response.json({ object: { type: 'commit', sha: 'main' } }),
    (url) => url.includes(sha) && Response.json({ ...manifest, name: 'wrong' }),
    () => Response.json({ ...manifest, version: '2.10.0-beta.1' }),
  ]) {
    let fail = true
    const f = fixture({ read: (url) => fail && read(url) })
    await f.update.run(); assert.equal(f.update.snapshot().phase, 'error'); assert.deepEqual(f.installs, [])
    fail = false; await f.update.run(); assert.equal(f.update.snapshot().phase, 'applied'); assert.equal(f.installs.length, 1)
  }
})

test('reports restart, activation override, cancellation and host failures without claiming success', async () => {
  for (const [phase, reply] of [
    ...['restart-required', 'overridden', 'cancelled'].map((application) => [application, ok({ application, version: manifest.version, bundle: pkg })]),
    ['error', ok({ application: 'failed', error: { code: 'operation-error' } })],
    ['error', { ok: false, error: { message: 'connection lost' } }],
    ['error', ok({ application: 'applied', bundle: pkg, version: '2.9.0' })],
  ]) {
    const { update, installs } = fixture({ install: () => reply })
    await update.run(); assert.equal(update.snapshot().phase, phase); assert.equal(installs.length, 1)
  }
})
