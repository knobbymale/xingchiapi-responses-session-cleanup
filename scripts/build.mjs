import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
// The one-shot CLI needs no named pipes, unlike esbuild's persistent JS service.
const result = spawnSync(process.execPath, [require.resolve('esbuild/bin/esbuild'),
  'lib/kernel-entry.js', '--outfile=dist/kernel.js', '--bundle', '--platform=node',
  '--target=node20', '--format=esm', '--legal-comments=inline', '--log-level=warning',
  '--banner:js=// billion-context/acp-kernel, unmodified upstream sources; see vendor/billion-context-kernel/LICENSE and SOURCE.md.',
], { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
