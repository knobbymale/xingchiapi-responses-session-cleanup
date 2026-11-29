import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = fileURLToPath(new URL('../', import.meta.url))
const upstream = resolve(root, process.argv[2] ?? '.upstream/billion-context-source')
const vendor = join(root, 'vendor/billion-context-kernel')
const commit = '24ba3ad09e82bdeddbc44aaa65545681ef4213bf'
const result = spawnSync('git', ['-C', upstream, 'diff', '--exit-code', commit, '--', 'kernel/src', 'kernel/LICENSE', 'kernel/PROVENANCE.md', 'kernel/package.json'], { stdio: 'inherit' })
if (result.error) throw result.error
assert.equal(result.status, 0, 'upstream working copy differs from pinned commit')
async function files(directory, prefix = '') {
  const result = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + entry.name
    if (entry.isDirectory()) result.push(...await files(join(directory, entry.name), path + '/'))
    else { assert.ok(entry.isFile(), `unexpected non-file ${path}`); result.push(path) }
  }
  return result.sort()
}
const sourceFiles = await files(join(upstream, 'kernel/src'))
assert.deepEqual(await files(join(vendor, 'src')), sourceFiles)
for (const path of sourceFiles) assert.deepEqual(await readFile(join(vendor, 'src', path)), await readFile(join(upstream, 'kernel/src', path)), `modified vendor source: ${path}`)
for (const [local, original] of [['LICENSE', 'LICENSE'], ['UPSTREAM-PROVENANCE.md', 'PROVENANCE.md'], ['upstream-package.json', 'package.json']]) {
  assert.deepEqual(await readFile(join(vendor, local)), await readFile(join(upstream, 'kernel', original)), `modified upstream metadata: ${local}`)
}
assert.equal(JSON.parse(await readFile(join(vendor, 'upstream-package.json'), 'utf8')).version, '0.0.214')
console.log(`Pinned ${commit}: ${sourceFiles.length} source files + 3 upstream metadata/license files are byte-identical (PASS)`)
