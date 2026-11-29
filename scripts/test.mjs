import { readdir } from 'node:fs/promises'
// node:test runs these suites in this process; avoid forked IPC on confined Windows.
const directory = new URL('../tests/', import.meta.url)
for (const file of (await readdir(directory)).filter((name) => name.endsWith('.test.js')).sort()) {
  await import(new URL(file, directory))
}
