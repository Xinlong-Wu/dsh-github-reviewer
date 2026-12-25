// Check what users install, rather than the development checkout's import graph.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const manifest = require('../package.json')
const root = new URL('../', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const pack = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], {
  cwd: root,
  encoding: 'utf8',
  shell: process.platform === 'win32',
}))[0]
const files = new Set(pack.files.map(file => file.path))
for (const path of [manifest.dsh.bundle.patch, manifest.exports['.'].default, manifest.exports['./client'].default,
  manifest.exports['./typert'].default, manifest.exports['./remote'].default, manifest.exports['./icon']]) {
  assert.ok(files.has(path.replace(/^\.\//, '')), `missing from npm package: ${path}`)
}
for (const language of ['en', 'zh']) {
  const path = manifest.exports['./locale/*.json'].replaceAll('*', language)
  assert.ok(files.has(path.slice(2)), `missing locale ${language}`)
  const { meta } = JSON.parse(read(path))
  assert.ok(meta.title && meta.description, `missing display metadata for ${language}`)
}

// A DSH browser entry registers a lazy factory. It must evaluate using only
// the module loader's baseline; npm resolving a dependency locally isn't enough.
let entry
runInNewContext(read(manifest.exports['./client'].default), {
  window: { __ModuleLoader__: { load: registration => { assert.equal(entry, undefined); entry = registration } } },
})
assert.equal(entry?.id, manifest.name)
const client = entry.factory(id => {
  assert.ok(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].includes(id), `unexpected Client external: ${id}`)
  return require(id)
})
assert.equal(typeof client.apply, 'function')
console.log(`${pack.filename}: Host, Client, Remote, icon and both locales present; browser factory loaded`)
