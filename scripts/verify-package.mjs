import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = fileURLToPath(new URL('../', import.meta.url))
const metadata = JSON.parse(await readFile(join(root, '.session-state/pack-result.json'), 'utf8'))[0]
assert.equal(basename(metadata.filename), metadata.filename)
const archive = resolve(root, process.argv[2] ?? metadata.filename)
assert.equal(metadata.filename, basename(archive))
const integrity = 'sha512-' + createHash('sha512').update(await readFile(archive)).digest('base64')
assert.equal(integrity, metadata.integrity, 'archive does not match npm pack result')
const paths = new Set(metadata.files.map((file) => file.path))
const required = [
  'index.js', 'lib/client.js', 'lib/provider-scope.js', 'lib/quick-compact.js', 'lib/local-summary.js', 'dist/kernel.js', 'cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json',
  'CHANGELOG.md', 'README.md', 'LICENSE', 'tests/integration.test.js', 'scripts/package-smoke.mjs',
  ...['LICENSE', 'SOURCE.md', 'UPSTREAM-PROVENANCE.md', 'upstream-package.json'].map((file) => `vendor/billion-context-kernel/${file}`),
]
for (const path of required) assert.ok(paths.has(path), `missing package entry: ${path}`)
assert.ok(![...paths].some((path) => /(?:^|\/)(?:node_modules|\.upstream|\.session-state)(?:\/|$)/.test(path)))
assert.ok(![...paths].some((path) => isAbsolute(path) || path.split('/').includes('..')))
const listed = spawnSync('tar', ['-tf', archive], { encoding: 'utf8' })
if (listed.error) throw listed.error
assert.equal(listed.status, 0, listed.stderr)
assert.deepEqual(listed.stdout.trimEnd().split(/\r?\n/).sort(), [...paths].map((path) => 'package/' + path).sort(), 'archive inventory differs from npm pack')
await mkdir(join(root, '.session-state'), { recursive: true })
const isolated = await mkdtemp(join(root, '.session-state/package-check-'))
const extracted = spawnSync('tar', ['-xf', archive, '-C', isolated], { stdio: 'inherit' })
if (extracted.error) throw extracted.error
assert.equal(extracted.status, 0, 'tar extraction failed')
const install = join(isolated, 'package')
// A valid inventory for yesterday's archive is not proof of today's build.
for (const path of paths) {
  assert.ok((await readFile(join(install, path))).equals(await readFile(join(root, path))), `archive contains stale bytes: ${path}`)
}
const manifest = JSON.parse(await readFile(join(install, 'package.json'), 'utf8'))
assert.equal(manifest.exports['./client'], './lib/client.js')
assert.equal(manifest.dsh.client.platform, 'web')
assert.equal(manifest.name, '@local/xingchiapi-responses-cleanup')
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
assert.match(await readFile(join(install, 'cordis.patch.yml'), 'utf8'), /id: xingchiapi-responses-cleanup/)
assert.match(await readFile(join(install, 'vendor/billion-context-kernel/LICENSE'), 'utf8'), /Additional Term — Attribution on Product Surfaces/)

// Supply only the declared production dependency closure, as physical copies.
// The loader below rejects resolution back into the checkout's node_modules.
const copied = new Map()
async function productionDependencies(source) {
  const owner = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  for (const name of Object.keys(owner.dependencies ?? {})) {
    const require = createRequire(join(source, 'package.json'))
    let directory = dirname(await realpath(require.resolve(name)))
    let dependency
    while (true) {
      try { dependency = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) } catch {}
      if (dependency?.name === name) break
      const parent = dirname(directory)
      assert.notEqual(directory, parent, `cannot locate ${name}`)
      directory = parent
    }
    if (copied.has(name)) { assert.equal(copied.get(name), dependency.version); continue }
    copied.set(name, dependency.version)
    await cp(directory, join(install, 'node_modules', name), {
      recursive: true, dereference: true,
      filter: (path) => !relative(directory, path).split(sep).includes('node_modules'),
    })
    await productionDependencies(directory)
  }
}
await productionDependencies(root)
// The temporary directory is in the checkout so nothing is written to a user
// profile. Guard both module systems against Node's ancestor-directory fallback.
const guard = join(isolated, 'guard.cjs')
await writeFile(guard, `const { relative, isAbsolute, sep } = require('node:path')
const Module = require('node:module')
function check(filename) {
  const path = relative(__dirname, filename)
  if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) throw new Error('Package escaped isolated tree: ' + filename)
}
const original = Module._resolveFilename
Module._resolveFilename = function (...args) {
  const filename = original.apply(this, args)
  if (isAbsolute(filename)) check(filename)
  return filename
}
module.exports = check
`)
await writeFile(join(isolated, 'loader.mjs'), `import { fileURLToPath } from 'node:url'
import check from './guard.cjs'
export async function resolve(specifier, context, next) {
  const result = await next(specifier, context)
  if (result.url.startsWith('file:')) check(fileURLToPath(result.url))
  return result
}
`)
await cp(join(install, 'scripts/package-smoke.mjs'), join(isolated, 'smoke.mjs'))
const smoke = spawnSync(process.execPath, ['--require', guard, '--experimental-loader', pathToFileURL(join(isolated, 'loader.mjs')).href, join(isolated, 'smoke.mjs')], {
  cwd: isolated, stdio: 'inherit', env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
})
if (smoke.error) throw smoke.error
assert.equal(smoke.status, 0, 'isolated package smoke failed')
console.log(JSON.stringify({ archive, integrity, entries: paths.size, productionDependencies: Object.fromEntries(copied), result: 'PASS (no checkout imports; no development dependencies)' }, null, 2))
assert.equal(relative(join(root, '.session-state'), isolated).split(sep).includes('..'), false)
await rm(isolated, { recursive: true, force: true })
